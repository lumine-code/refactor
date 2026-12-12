const { Range, TextBuffer } = require("lumine");

function editorInWindow(editors, buffer, window) {
  return (
    window &&
    editors.find(
      (editor) =>
        editor.getBuffer() === buffer &&
        !editor.isReadOnly() &&
        lumine.workspace.paneForItem(editor)?.getContainer()?.getWindow() === window,
    )
  );
}

// Tracks everything a rename touched so the whole operation can be described,
// reverted, and disposed of as one unit. Open editors are indexed separately
// from the buffers we had to load ourselves for files that were not open.
class RenameResponse {
  constructor() {
    this.editorCheckpointIndex = new Map();
    this.bufferCheckpointIndex = new Map();
    this.editorSaveSettings = new Map();
  }

  dispose() {
    // A rename job likely loaded buffers for files that were not open in the
    // workspace; destroy them before dropping the index that references them.
    for (const buffer of this.bufferCheckpointIndex.keys()) {
      buffer.destroy();
    }
    this.editorCheckpointIndex.clear();
    this.bufferCheckpointIndex.clear();
    this.editorSaveSettings.clear();
  }

  addEditorCheckpoint(editor, checkpoint, shouldSave = false) {
    this.editorCheckpointIndex.set(editor, checkpoint);
    this.editorSaveSettings.set(editor, shouldSave);
  }

  addBufferCheckpoint(buffer, checkpoint) {
    this.bufferCheckpointIndex.set(buffer, checkpoint);
  }

  relativizePath(filePath) {
    const [, relative] = lumine.project.relativizePath(filePath);
    return relative;
  }

  describe() {
    const editorFiles = [...this.editorCheckpointIndex.keys()].map((editor) =>
      this.relativizePath(editor.getPath()),
    );
    const bufferFiles = [...this.bufferCheckpointIndex.keys()].map((buffer) =>
      this.relativizePath(buffer.getPath()),
    );
    return { editorFiles, bufferFiles };
  }

  // Reverts every buffer to its pre-rename checkpoint. Buffers that were
  // saved as part of the rename are saved again so the disk state reverts too.
  async revert() {
    const promises = [];
    for (const [editor, checkpoint] of this.editorCheckpointIndex) {
      editor.revertToCheckpoint(checkpoint);
      if (this.editorSaveSettings.get(editor)) promises.push(editor.save());
    }
    for (const [buffer, checkpoint] of this.bufferCheckpointIndex) {
      buffer.revertToCheckpoint(checkpoint);
      promises.push(buffer.save());
    }
    return Promise.all(promises);
  }
}

const ApplyEdits = {
  // Ranges in a batch refer to one version. Apply the batch from the end
  // toward the start, reversing same-position insertions to preserve their order.
  // Consecutive batches may use ranges from the previous batch's output.
  applyEditsToBuffer(buffer, batches) {
    const checkpoint = buffer.createCheckpoint();
    try {
      for (const edits of batches) {
        const ordered = edits.map(({ oldRange, newText }, index) => ({
          range: Range.fromObject(oldRange),
          newText,
          index,
        }));
        ordered.sort(
          (left, right) => right.range.start.compare(left.range.start) || right.index - left.index,
        );
        buffer.transact(() => {
          for (const { range, newText } of ordered) buffer.setTextInRange(range, newText);
        });
      }
      buffer.groupChangesSinceCheckpoint(checkpoint);
      return checkpoint;
    } catch (error) {
      buffer.revertToCheckpoint(checkpoint);
      throw error;
    }
  },

  findEditorForPath(filePath, sourceEditor, window) {
    if (sourceEditor && !sourceEditor.isDestroyed() && sourceEditor.getPath() === filePath)
      return sourceEditor;

    const workspace = lumine.workspace;
    const editors = workspace.getTextEditorsForPath(filePath, { exact: true });
    const [editor] = editors;
    if (editors.length < 2 || !window || editor.isReadOnly()) return editor;
    // Keep the first document for an ambiguous path. Window preference can
    // only change which view of that document represents the edit.
    return editorInWindow(editors, editor.getBuffer(), window) ?? editor;
  },

  shouldSaveEditor(editor) {
    if (editor.getFileState() !== "unmodified") return false;
    const scope = editor.getGrammar()?.scopeName;
    // The save-after-edit decision honors scoped settings, so a user can opt
    // into automatic saves for some languages only.
    return scope
      ? lumine.config.get("refactor.saveAfterEditInOpenBuffers", { scope: [scope] })
      : lumine.config.get("refactor.saveAfterEditInOpenBuffers");
  },

  // Applies a rename edit set — a `Map` of absolute file path to an array of
  // `{ oldRange, newText }` edits — across the workspace. Files that are open
  // are edited in place (and saved only per the saveAfterEditInOpenBuffers
  // setting when they were unmodified); files that are not open are loaded
  // into buffers, edited, and saved immediately. Resolves to a
  // `RenameResponse`; if any file fails, everything reverts and the error is
  // rethrown.
  async execute(
    fileMap,
    { orderedEdits, sourceEditor, window, isCurrent = () => true, willApply = () => {} } = {},
  ) {
    const renameResponse = new RenameResponse();
    const promises = [];
    const loading = [];
    const loadedBuffers = new Set();
    const transferredBuffers = new Set();
    const targets = [];
    let committed = false;
    const captureTarget = (target, buffer) => {
      target.buffer = buffer;
      target.textRevision = buffer.getTextRevision();
      target.pathRevision = buffer.getPathRevision();
    };
    const staleTarget = () => {
      const error = new Error("Rename targets changed before the edits could be applied.");
      error.name = "AbortError";
      throw error;
    };
    const assertCurrent = (target) => {
      if (!committed && !isCurrent()) staleTarget();
      if (!target) return;
      const { buffer } = target;
      if (
        buffer.isDestroyed() ||
        buffer.getPathRevision() !== target.pathRevision ||
        buffer.getTextRevision() !== target.textRevision
      )
        staleTarget();

      if (!target.editor) {
        if (lumine.workspace.getTextEditorsForPath(target.filePath, { exact: true }).length)
          staleTarget();
        return;
      }

      if (target.editor.isDestroyed() || target.editor.getBuffer() !== buffer) {
        const editors = lumine.workspace.getTextEditorsForBuffer(buffer);
        target.editor = editorInWindow(editors, buffer, window) ?? editors[0];
      }
      if (!target.editor || target.editor.isReadOnly()) staleTarget();
    };

    try {
      const batchesByPath = new Map(orderedEdits);
      for (const [filePath, edits] of fileMap || []) batchesByPath.set(filePath, [edits]);
      for (const [filePath, batches] of batchesByPath) {
        const editor = this.findEditorForPath(filePath, sourceEditor, window);
        const target = { filePath, batches, editor };
        targets.push(target);
        if (editor) captureTarget(target, editor.getBuffer());
        else
          loading.push(
            TextBuffer.load(filePath).then((buffer) => {
              loadedBuffers.add(buffer);
              captureTarget(target, buffer);
            }),
          );
      }
      // Loading is still preparation: no buffer may be changed before the
      // originating request and all loaded targets have been checked again.
      await Promise.all(loading);
      assertCurrent();
      for (const target of targets) assertCurrent(target);
      willApply();
      committed = true;
      for (const target of targets) {
        assertCurrent(target);
        const { editor, buffer, batches } = target;
        if (editor) {
          const shouldSave = this.shouldSaveEditor(editor);
          const checkpoint = this.applyEditsToBuffer(buffer, batches);
          renameResponse.addEditorCheckpoint(editor, checkpoint, shouldSave);
          if (shouldSave) promises.push(editor.save());
        } else {
          const checkpoint = this.applyEditsToBuffer(buffer, batches);
          renameResponse.addBufferCheckpoint(buffer, checkpoint);
          transferredBuffers.add(buffer);
          promises.push(buffer.save());
        }
      }
      await Promise.all(promises);
      return renameResponse;
    } catch (error) {
      // A failure in any file reverts every file so the rename stays atomic.
      await Promise.allSettled([...loading, ...promises]);
      try {
        await renameResponse.revert();
      } finally {
        renameResponse.dispose();
      }
      throw error;
    } finally {
      for (const buffer of loadedBuffers) {
        if (!transferredBuffers.has(buffer)) buffer.destroy();
      }
    }
  },
};

module.exports = ApplyEdits;
