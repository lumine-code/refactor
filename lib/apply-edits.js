const { Range, TextBuffer } = require("lumine");
const DISK_COMPARISON_BATCH = 8;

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

// A checkpoint reverts every subsequent change, including edits made by the
// user. Keep the revision owned by this rename and validate all targets before
// touching any of them, including files that are no longer in the workspace.
class RenameResponse {
  targets = [];
  disposed = false;
  undo = null;

  dispose() {
    this.disposed = true;
    if (!this.undo) this.release();
  }

  release() {
    for (const { editor, buffer } of this.targets) {
      if (!editor) buffer.destroy();
    }
    this.targets.length = 0;
  }

  add({ editor, buffer, filePath, pathRevision, textRevision }, checkpoint) {
    const target = {
      editor,
      buffer,
      filePath,
      pathRevision,
      checkpoint,
      changed: buffer.getTextRevision() !== textRevision,
      textRevision: buffer.getTextRevision(),
      fileState: buffer.getFileState(),
      encoding: buffer.getEncoding(),
      saved: false,
    };
    this.targets.push(target);
    return target;
  }

  async save(target) {
    await (target.editor ?? target.buffer).save();
    target.saved = true;
    target.fileState = "unmodified";
  }

  async describe(sorting) {
    const editorFiles = [];
    const bufferFiles = [];
    for (const { editor, filePath } of this.targets) {
      (editor ? editorFiles : bufferFiles).push(filePath);
    }
    const display = async (files) => {
      const ordered = sorting && files.length > 1 ? await sorting.sortProjectPaths(files) : files;
      return ordered.map((file) => lumine.project.relativizePath(file)[1]);
    };
    return { editorFiles: await display(editorFiles), bufferFiles: await display(bufferFiles) };
  }

  revert() {
    if (this.disposed) return Promise.resolve(false);
    // Repeated clicks share one undo. The notification may be dismissed while
    // a file comparison or save is pending. Keep its buffers alive until then.
    return (this.undo ??= Promise.resolve()
      .then(() => this.restore())
      .finally(() => {
        this.disposed = true;
        this.release();
      }));
  }

  async restore() {
    const targets = this.targets.filter((target) => target.changed);
    if (!targets.every(currentTarget)) return false;
    const saved = targets.filter((target) => target.saved);
    // Keep outstanding file comparisons bounded on large project renames.
    for (let offset = 0; offset < saved.length; offset += DISK_COMPARISON_BATCH) {
      const batch = saved.slice(offset, offset + DISK_COMPARISON_BATCH);
      const matches = await Promise.all(batch.map(matchesDisk));
      if (this.disposed || !matches.every(Boolean)) return false;
    }
    if (this.disposed || !targets.every(currentTarget)) return false;
    if (
      !targets.every(
        ({ buffer, checkpoint }) => buffer.getChangesSinceCheckpoint(checkpoint).length,
      )
    )
      return false;

    const restored = [];
    try {
      for (const target of targets) {
        // A previous revert can synchronously close or edit a later target.
        if (!currentTarget(target) || !restoreBuffer(target, restored)) break;
      }
    } catch (error) {
      return compensate(restored, error);
    }
    if (restored.length !== targets.length || !targets.every(currentTarget))
      return compensate(restored);

    // Once writes have started a rejection does not prove that the file was
    // untouched. Report every failed destination instead of guessing at disk state.
    const results = await Promise.allSettled(
      saved.map(async (target) => {
        if (!currentTarget(target)) throw new Error("The document changed before saving.");
        await this.save(target);
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            new Error(`${saved[index].filePath}: ${result.reason?.message ?? result.reason}`, {
              cause: result.reason,
            }),
          ]
        : [],
    );
    if (failures.length) throw incompleteUndo(failures);
    return true;
  }
}

function restoreBuffer(target, restored) {
  const { buffer, checkpoint, textRevision } = target;
  const renamed = buffer.getTextSnapshot();
  // Capture the checkpoint's own revision, before a change listener can
  // append a second transaction to the same buffer.
  let revision;
  const subscription = buffer.onDidApplyChanges(({ beforeRevision, afterRevision }) => {
    if (beforeRevision === textRevision) revision = afterRevision;
  });
  try {
    return buffer.revertToCheckpoint(checkpoint);
  } finally {
    subscription.dispose();
    if (buffer.getTextRevision() !== textRevision) {
      target.textRevision = revision;
      target.fileState = buffer.getFileState();
      restored.push({ target, renamed });
    }
  }
}

function incompleteUndo(failures) {
  return new AggregateError(
    failures,
    `Rename undo was incomplete. Check these files:\n${failures.map((error) => error.message).join("\n")}`,
  );
}

function compensate(restored, cause) {
  const failures = [];
  for (const { target, renamed } of restored.reverse()) {
    try {
      if (!currentTarget(target)) throw new Error("The document changed during undo.");
      target.buffer.setTextViaDiff(renamed);
    } catch (error) {
      failures.push(new Error(`${target.filePath}: ${error.message}`, { cause: error }));
    }
  }
  if (failures.length) throw incompleteUndo(cause ? [cause, ...failures] : failures);
  if (cause) throw cause;
  return false;
}

function currentTarget(target) {
  const { buffer, filePath } = target;
  if (
    buffer.isDestroyed() ||
    buffer.getPathRevision() !== target.pathRevision ||
    buffer.getTextRevision() !== target.textRevision ||
    buffer.getFileState() !== target.fileState ||
    buffer.getEncoding() !== target.encoding
  )
    return false;
  if (!target.editor) return lumine.workspace.getTextEditorsForPath(filePath).length === 0;
  if (target.editor.isDestroyed() || target.editor.getBuffer() !== buffer) {
    const sibling = lumine.workspace
      .getTextEditorsForBuffer(buffer)
      .find((editor) => !editor.isReadOnly());
    if (!sibling) return false;
    target.editor = sibling;
  }
  return !target.editor.isReadOnly();
}

async function matchesDisk(target) {
  try {
    // Watcher delivery can lag behind a direct external write. Compare the
    // persisted text in the buffer's encoding before scheduling another save.
    const { matches, lossyRead } = await target.buffer.compareFileWithBaseText(target.filePath);
    return matches && !lossyRead;
  } catch {
    return false;
  }
}

const ApplyEdits = {
  // Ranges in a batch refer to one version. Apply the batch from the end
  // toward the start, reversing same-position insertions to preserve their order.
  // Consecutive batches may use ranges from the previous batch's output.
  applyEditsToBuffer(buffer, batches) {
    const checkpoint = buffer.createCheckpoint();
    // One transaction keeps dependent batches together. Core rolls it back
    // on an edit error and publishes observers only after the final batch.
    const revision = buffer.transact(() => {
      for (const edits of batches) {
        const ordered = edits.map(({ oldRange, newText }, index) => ({
          range: Range.fromObject(oldRange),
          newText,
          index,
        }));
        ordered.sort(
          (left, right) => right.range.start.compare(left.range.start) || right.index - left.index,
        );
        for (const { range, newText } of ordered) buffer.setTextInRange(range, newText);
      }
      return buffer.getTextRevision();
    });
    if (buffer.getTextRevision() !== revision)
      throw new Error(
        `Another edit interrupted the rename in '${buffer.getPath()}'. The edited text was preserved.`,
      );
    return checkpoint;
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
      if (willApply() === false) staleTarget();
      committed = true;
      for (const target of targets) {
        assertCurrent(target);
        const { editor, buffer, batches } = target;
        const shouldSave = !editor || this.shouldSaveEditor(editor);
        const checkpoint = this.applyEditsToBuffer(buffer, batches);
        const entry = renameResponse.add(target, checkpoint);
        if (!editor) transferredBuffers.add(buffer);
        if (shouldSave && entry.changed) promises.push(renameResponse.save(entry));
      }
      await Promise.all(promises);
      return renameResponse;
    } catch (error) {
      // Wait until no write can race a rollback, then protect later changes
      // with the same checks as a user-initiated undo.
      await Promise.allSettled([...loading, ...promises]);
      try {
        if (!(await renameResponse.revert()))
          throw new Error("The rename failed and changed targets prevented rollback.", {
            cause: error,
          });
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
