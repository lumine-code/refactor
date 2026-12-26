const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TextBuffer } = require("lumine");

describe("refactor request ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, packagePath, editor, directory, filePath, otherPath, providers;

  function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  async function flush() {
    for (let turn = 0; turn < 15; turn++) await Promise.resolve();
  }

  function provide(t, overrides = {}) {
    const provider = {
      grammarScopes: [editor.getGrammar().scopeName],
      rename: t.mock.fn(async () => null),
      ...overrides,
    };
    const edge = lumine.packages.serviceHub.provide("refactor.provider", "1.0.0", provider);
    providers.push(edge);
    return { provider, edge };
  }

  function edits() {
    return {
      outcome: "edits",
      edits: new Map([
        [
          filePath,
          [
            {
              oldRange: [
                [0, 0],
                [0, 3],
              ],
              newText: "new",
            },
          ],
        ],
        [
          otherPath,
          [
            {
              oldRange: [
                [0, 0],
                [0, 3],
              ],
              newText: "new",
            },
          ],
        ],
      ]),
    };
  }

  async function confirm(provider) {
    const pending = mainModule.rename();
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const dialog = mainModule.dialog.inputDialog;
    dialog.getQueryEditor().setText("new");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");
    await conditionPromise(() => provider.rename.mock.callCount() === 1);
    return { pending };
  }

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage("refactor");
    mainModule = pack.mainModule;
    packagePath = pack.path;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "rename-owned-"));
    filePath = path.join(directory, "origin.txt");
    otherPath = path.join(directory, "closed.txt");
    fs.writeFileSync(filePath, "old text");
    fs.writeFileSync(otherPath, "old target");
    editor = await lumine.workspace.open(filePath);
    editor.setCursorBufferPosition([0, 1]);
    providers = [];
  });

  afterEach(async () => {
    for (const provider of providers) provider.dispose();
    mainModule.dialog?.finish(null);
    await mainModule.dialog?.destroy();
    if (lumine.packages.isPackageActive("refactor"))
      await lumine.packages.deactivatePackage("refactor");
    await lumine.workspace.discardEditorWindows();
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    const relative = path.relative(os.tmpdir(), directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Temporary directory escaped its root");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("retires an in-flight rename when the source becomes read-only", async (t) => {
    const response = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => response.promise),
    });
    const { pending } = await confirm(provider);
    editor.setReadOnly(true);
    response.resolve(edits());
    await pending;
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("rejects an entire edit set before changing any read-only target", async () => {
    const other = await lumine.workspace.open(otherPath);
    other.setReadOnly(true);
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    await assert.rejects(apply.execute(edits().edits), { name: "AbortError" });
    assert.equal(editor.getText(), "old text");
    assert.equal(other.getText(), "old target");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("keeps distinct drafts for one path separate and uses the invoking buffer for its own edit", async (t) => {
    const workspace = lumine.workspace;
    const secondWindow = await workspace.openEditorWindow({ show: false });
    const draft = workspace.buildTextEditor({
      buffer: new TextBuffer({ filePath, text: "old remote draft" }),
    });
    secondWindow.getEditorContainer().getActivePane().addItem(draft);
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const fileEdits = new Map([[filePath, edits().edits.get(filePath)]]);
    const scan = t.mock.method(workspace, "getTextEditors");
    const lookup = t.mock.method(workspace, "getTextEditorsForPath");
    const load = t.mock.method(TextBuffer, "load");

    const ordinary = await apply.execute(fileEdits, { window: secondWindow });
    try {
      assert.equal(editor.getText(), "new text");
      assert.equal(draft.getText(), "old remote draft");
      await ordinary.revert();
    } finally {
      ordinary.dispose();
    }

    const invoked = await apply.execute(fileEdits, { sourceEditor: draft, window: secondWindow });
    invoked.dispose();
    assert.equal(draft.getText(), "new remote draft");
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(filePath, "utf8"), "old text");
    assert.equal(scan.mock.callCount(), 0);
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [[filePath, { exact: true }]],
    );
    assert.equal(load.mock.callCount(), 0);
  });

  it("does not recreate a prompt when preparation completes after deactivation", async (t) => {
    const prepared = deferred();
    provide(t, { prepareRename: () => prepared.promise });
    t.mock.method(mainModule, "promptForName");
    const pending = mainModule.rename();
    await lumine.packages.deactivatePackage("refactor");
    prepared.resolve({
      range: [
        [0, 0],
        [0, 3],
      ],
      placeholder: "old",
    });
    await flush();
    assert.equal(mainModule.promptForName.mock.callCount(), 0);
    mainModule.dialog?.finish(null);
    await pending;
  });

  it("settles a pending prompt when its package is deactivated", async (t) => {
    provide(t);
    let settled = false;
    const pending = mainModule.rename().then(() => {
      settled = true;
    });
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const oldDialog = mainModule.dialog;
    await lumine.packages.deactivatePackage("refactor");
    await flush();
    assert.equal(settled, true);
    oldDialog.finish(null);
    await pending;
  });

  it("settles a superseded prompt without hiding or changing the newer prompt", async (t) => {
    provide(t);
    let settled = false;
    const first = mainModule.rename().then(() => {
      settled = true;
    });
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const oldResolve = mainModule.dialog.resolve;
    editor.setCursorBufferPosition([0, 5]);
    const second = mainModule.rename();
    await flush();
    assert.equal(settled, true);
    assert.equal(mainModule.dialog.inputDialogHost.isVisible(), true);
    assert.equal(mainModule.dialog.inputDialog.getQuery(), "text");
    oldResolve?.(null);
    mainModule.dialog.finish(null);
    await Promise.all([first, second]);
  });

  it("does not retire a newer activation's reused provider when an old manual lease is disposed", async (t) => {
    const provider = {
      grammarScopes: [editor.getGrammar().scopeName],
      rename: t.mock.fn(async () => null),
    };
    const oldLease = mainModule.consumeRefactor(provider);
    await lumine.packages.deactivatePackage("refactor");
    mainModule = (await lumine.packages.activatePackage("refactor")).mainModule;
    const currentLease = mainModule.consumeRefactor(provider);
    providers.push(currentLease);
    const pending = mainModule.rename();
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const request = mainModule.renameRequest;
    oldLease.dispose();
    assert.ok(mainModule.providers.includes(provider));
    assert.equal(mainModule.renameRequest, request);
    assert.equal(mainModule.dialog.inputDialogHost.isVisible(), true);
    mainModule.dialog.finish(null);
    await pending;
  });

  it("ignores a provider edit result returned after deactivation", async (t) => {
    const result = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    await lumine.packages.deactivatePackage("refactor");
    result.resolve(edits());
    await pending;
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("does not overwrite source text edited while a provider response is pending", async (t) => {
    const result = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    editor.setText("User changed the text");
    result.resolve(edits());
    await pending;
    assert.equal(editor.getText(), "User changed the text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("rejects a withdrawn provider's pending edit result", async (t) => {
    const result = deferred();
    const dispose = t.mock.fn();
    const { provider, edge } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    edge.dispose();
    result.resolve({ ...edits(), dispose });
    await pending;
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("releases the result once when a provider retires between resolution and delivery", async (t) => {
    const result = deferred();
    const dispose = t.mock.fn();
    const { provider, edge } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    result.resolve({ ...edits(), dispose });
    queueMicrotask(() => edge.dispose());
    await pending;
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  for (const [context, change] of [
    ["path", (target) => target.getBuffer().setPath(path.join(directory, "changed.txt"))],
    ["cursor", (target) => target.setCursorBufferPosition([0, 5])],
    ["destroyed editor", (target) => target.destroy()],
  ]) {
    it(`does not open a prompt after preparation outlives its ${context} context`, async (t) => {
      const prepared = deferred();
      provide(t, { prepareRename: () => prepared.promise });
      t.mock.method(mainModule, "promptForName", async () => null);
      const pending = mainModule.rename();
      change(editor);
      prepared.resolve({
        range: [
          [0, 0],
          [0, 3],
        ],
      });
      let failure;
      await pending.catch((error) => {
        failure = error;
      });
      assert.equal(failure, undefined);
      assert.equal(mainModule.promptForName.mock.callCount(), 0);
    });
  }

  it("suppresses retired provider errors rather than posting a late notification", async (t) => {
    const result = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    await lumine.packages.deactivatePackage("refactor");
    t.mock.method(lumine.notifications, "addError");
    result.reject(new Error("Retired provider failed"));
    await pending;
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("does not post an obsolete provider error after the source text changes", async (t) => {
    const result = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => result.promise),
    });
    const { pending } = await confirm(provider);
    editor.setText("User changed the source");
    t.mock.method(lumine.notifications, "addError");
    result.reject(new Error("Old symbol request failed"));
    await pending;
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    assert.equal(editor.getText(), "User changed the source");
  });

  it("abandons loaded-file edits without touching any target when loading outlives deactivation", async (t) => {
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    t.mock.method(TextBuffer, "load", (target) =>
      target === otherPath ? gate.promise : load(target),
    );
    const { provider } = provide(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(edits()),
      ),
    });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.mock.callCount() > 0);
    assert.equal(editor.getText(), "old text");
    await lumine.packages.deactivatePackage("refactor");
    gate.resolve(loaded);
    await pending;
    await conditionPromise(() => loaded.isDestroyed());
    assert.equal(editor.getText(), "old text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("preserves provider-owned applied edits without applying them a second time", async (t) => {
    lumine.config.set("refactor.offerUndoNotification", true);
    const dispose = t.mock.fn();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => {
        editor.setText("Provider already applied its rename");
        return Promise.resolve({ outcome: "applied", paths: [filePath], dispose });
      }),
    });
    const { pending } = await confirm(provider);
    await pending;
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(editor.getText(), "Provider already applied its rename");
    assert.equal(
      lumine.notifications.getNotifications().some((item) => item.getType() === "success"),
      true,
    );
  });

  it("leaves user changes in another target alone while unopened files are still loading", async (t) => {
    const targetPath = path.join(directory, "open-target.txt");
    fs.writeFileSync(targetPath, "old target");
    const targetEditor = await lumine.workspace.open(targetPath);
    lumine.workspace.paneForItem(editor).activateItem(editor);
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    t.mock.method(TextBuffer, "load", (target) =>
      target === otherPath ? gate.promise : load(target),
    );
    const result = edits();
    result.edits.set(targetPath, [
      {
        oldRange: [
          [0, 0],
          [0, 3],
        ],
        newText: "new",
      },
    ]);
    const { provider } = provide(t, {
      rename: t.mock.fn(async () => result),
    });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.mock.callCount() > 0);
    targetEditor.setText("User changed this target");
    gate.resolve(loaded);
    await pending;
    assert.equal(editor.getText(), "old text");
    assert.equal(targetEditor.getText(), "User changed this target");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    assert.equal(loaded.isDestroyed(), true);
  });

  for (const change of ["text", "path"]) {
    it(`rejects a target whose ${change} changed and returned during preparation`, async (t) => {
      const apply = require(path.join(packagePath, "lib/apply-edits"));
      const buffer = editor.getBuffer();
      const loaded = await TextBuffer.load(otherPath);
      const gate = deferred();
      t.mock.method(TextBuffer, "load", () => gate.promise);
      const textChanges = t.mock.method(buffer, "onDidChange");
      const pathChanges = t.mock.method(buffer, "onDidChangePath");
      const pending = apply.execute(edits().edits);
      try {
        assert.equal(textChanges.mock.callCount(), 0);
        assert.equal(pathChanges.mock.callCount(), 0);
        if (change === "text") {
          buffer.setText("user edit");
          assert.equal(buffer.undo(), true);
        } else {
          buffer.setPath(`${filePath}.moved`);
          buffer.setPath(filePath);
        }
        assert.equal(buffer.getText(), "old text");
        assert.equal(buffer.getPath(), filePath);

        gate.resolve(loaded);
        await assert.rejects(pending, { name: "AbortError" });
        assert.equal(buffer.getText(), "old text");
        assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
        assert.equal(loaded.isDestroyed(), true);
      } finally {
        gate.resolve(loaded);
        await Promise.allSettled([pending]);
      }
    });
  }

  it("rolls back earlier targets when an observer changes the next buffer during application", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    let updated = false;
    const subscription = editor.getBuffer().onDidChangeText(() => {
      if (updated) return;
      updated = true;
      other.setText("changed by an observer");
    });
    try {
      await assert.rejects(apply.execute(edits().edits), { name: "AbortError" });
      assert.equal(updated, true);
      assert.equal(editor.getText(), "old text");
      assert.equal(other.getText(), "changed by an observer");
      assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    } finally {
      subscription.dispose();
    }
  });

  it("does not save an isolated loaded buffer over a target opened while loading", async (t) => {
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    const originalLoad = TextBuffer.load;
    t.mock.method(TextBuffer, "load", (target) =>
      target === otherPath ? gate.promise : load(target),
    );
    const { provider } = provide(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(edits()),
      ),
    });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.mock.callCount() > 0);
    TextBuffer.load.mock.mockImplementation(originalLoad);
    const newEditor = await lumine.workspace.open(otherPath);
    newEditor.setText("New open editor text");
    gate.resolve(loaded);
    await pending;
    assert.equal(editor.getText(), "old text");
    assert.equal(newEditor.getText(), "New open editor text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    assert.equal(loaded.isDestroyed(), true);
  });

  it("revalidates the same buffer when its original view closes during another target's load", async (t) => {
    const workspace = lumine.workspace;
    const sibling = editor.copy();
    workspace.paneForItem(editor).splitRight({ items: [sibling], activate: false });
    const buffer = editor.getBuffer();
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    t.mock.method(TextBuffer, "load", () => gate.promise);
    const lookup = t.mock.method(workspace, "getTextEditorsForBuffer");
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const pending = apply.execute(edits().edits, { window: workspace.getMainWindow() });
    try {
      assert.deepEqual(
        TextBuffer.load.mock.calls.map((call) => call.arguments),
        [[otherPath]],
      );
      editor.destroy();
      assert.equal(sibling.getBuffer(), buffer);
      gate.resolve(loaded);
      const response = await pending;
      response.dispose();

      assert.deepEqual(
        lookup.mock.calls.map((call) => call.arguments),
        [[buffer]],
      );
      assert.equal(sibling.getText(), "new text");
      assert.equal(fs.readFileSync(otherPath, "utf8"), "new target");
    } finally {
      gate.resolve(loaded);
      await Promise.allSettled([pending]);
    }
  });

  it("keeps a second transaction made by an observer of the renamed buffer", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const buffer = editor.getBuffer();
    const listener = buffer.onDidChangeText(() => {
      listener.dispose();
      buffer.append(" by hand");
    });
    await assert.rejects(
      apply.execute(edits().edits),
      (error) => error instanceof Error && /Another edit interrupted/.test(error.message),
    );
    assert.equal(editor.getText(), "new text by hand");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    editor.undo();
    assert.equal(editor.getText(), "new text");
  });

  it("compensates a previous undo when its listener edits the next target", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    const listener = editor.getBuffer().onDidChangeText(() => {
      listener.dispose();
      other.getBuffer().append(" by hand");
    });
    assert.equal(await response.revert(), false);
    assert.equal(editor.getText(), "new text");
    assert.equal(other.getText(), "new target by hand");
  });

  it("compensates earlier buffers and propagates an exception during undo", async (t) => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    t.mock.method(other.getBuffer(), "revertToCheckpoint", () => {
      throw new Error("undo failed");
    });
    await assert.rejects(
      response.revert(),
      (error) => error instanceof Error && error.message === "undo failed",
    );
    assert.equal(editor.getText(), "new text");
    assert.equal(other.getText(), "new target");
  });

  it("reports an incomplete undo rather than compensating over a new edit", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    const listener = other.getBuffer().onDidChangeText(() => {
      listener.dispose();
      editor.getBuffer().append(" by hand");
    });
    await assert.rejects(
      response.revert(),
      (error) => error instanceof Error && /incomplete[\s\S]*origin\.txt/.test(error.message),
    );
    assert.equal(editor.getText(), "old text by hand");
    assert.equal(other.getText(), "new target");
  });

  it("reports every file that failed to save during undo", async (t) => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    lumine.config.set("refactor.saveAfterEditInOpenBuffers", true);
    const response = await apply.execute(edits().edits);
    t.mock.method(
      editor,
      "save",
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("first save")),
    );
    t.mock.method(
      other,
      "save",
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("second save")),
    );
    await assert.rejects(
      response.revert(),
      (error) =>
        error instanceof Error &&
        /incomplete[\s\S]*origin\.txt: first save[\s\S]*closed\.txt: second save/.test(
          error.message,
        ),
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), "new text");
    assert.equal(fs.readFileSync(otherPath, "utf8"), "new target");
  });

  it("retires an unresponsive provider on unload and allows new renames after cancellation", async (t) => {
    const held = deferred();
    const { provider } = provide(t, {
      rename: t.mock.fn(() => held.promise),
    });
    const { pending } = await confirm(provider);
    const signal = provider.rename.mock.calls.at(0).arguments[3].signal;
    const closing = new AbortController();
    try {
      await mainModule.prepareToUnloadWindow(closing.signal);
      assert.equal(signal.aborted, true);
      await pending;
      await mainModule.rename();
      assert.equal(provider.rename.mock.callCount(), 1);
      closing.abort();
      t.mock.method(mainModule, "promptForName", async () => "other");
      provider.rename.mock.mockImplementation(
        ((value) => () => {
          return Promise.resolve(value);
        })({ outcome: "aborted" }),
      );
      await mainModule.rename();
      assert.equal(provider.rename.mock.callCount(), 2);
    } finally {
      closing.abort();
      held.resolve(null);
    }
  });

  it("drains rename and undo writes and blocks undo until the close is cancelled", async (t) => {
    lumine.config.set("refactor.offerUndoNotification", true);
    const loaded = await TextBuffer.load(otherPath);
    t.mock.method(TextBuffer, "load", async () => loaded);
    const save = loaded.save.bind(loaded);
    const gate = deferred(),
      undoGate = deferred();
    let saves = 0;
    const saving = t.mock.method(loaded, "save", async () => {
      await (++saves === 1 ? gate : undoGate).promise;
      return save();
    });
    const { provider } = provide(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(edits()),
      ),
    });
    const closing = new AbortController(),
      retry = new AbortController();
    let notification;
    try {
      const { pending } = await confirm(provider);
      await conditionPromise(() => saving.mock.callCount() > 0);
      let drained = false;
      const ready = mainModule.prepareToUnloadWindow(closing.signal).then(() => (drained = true));
      await flush();
      assert.equal(drained, false);
      gate.resolve();
      await Promise.all([pending, ready]);
      notification = lumine.notifications
        .getNotifications()
        .find((item) => item.getOptions().buttons?.[0]?.text === "Undo");
      const undo = notification.getOptions().buttons[0].onDidClick;
      await undo();
      assert.equal(editor.getText(), "new text");
      assert.equal(saving.mock.callCount(), 1);

      closing.abort();
      const reverting = undo();
      await conditionPromise(() => saving.mock.callCount() === 2);
      drained = false;
      const done = mainModule.prepareToUnloadWindow(retry.signal).then(() => (drained = true));
      await flush();
      assert.equal(drained, false);
      undoGate.resolve();
      await Promise.all([reverting, done]);
      assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
      assert.equal(loaded.isDestroyed(), true);
    } finally {
      gate.resolve();
      undoGate.resolve();
      closing.abort();
      retry.abort();
      notification?.dismiss();
    }
  });

  it("shares an undo and restores both the editor and an unchanged file", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const response = await apply.execute(edits().edits);
    try {
      const undo = response.revert();
      assert.equal(response.revert(), undo);
      assert.equal(await undo, true);
      assert.equal(editor.getText(), "old text");
      assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    } finally {
      response.dispose();
    }
  });

  for (const change of [
    "edited",
    "reopened",
    "overwritten on disk",
    "retargeted",
    "lost history",
  ]) {
    it(`refuses the whole undo if the last target was ${change}`, async () => {
      const apply = require(path.join(packagePath, "lib/apply-edits"));
      let other = ["reopened", "overwritten on disk"].includes(change)
        ? null
        : await lumine.workspace.open(otherPath);
      const response = await apply.execute(edits().edits);
      try {
        if (change === "edited") other.getBuffer().append(" by hand");
        if (change === "reopened") other = await lumine.workspace.open(otherPath);
        if (change === "overwritten on disk") fs.writeFileSync(otherPath, "out target");
        if (change === "retargeted") {
          other.getBuffer().setPath(otherPath + ".tmp");
          other.getBuffer().setPath(otherPath);
        }
        if (change === "lost history") other.getBuffer().clearUndoStack();
        const diskText = fs.readFileSync(otherPath, "utf8");
        assert.equal(await response.revert(), false);
        assert.equal(editor.getText(), "new text");
        if (other)
          assert.equal(other.getText(), change === "edited" ? "new target by hand" : "new target");
        assert.equal(fs.readFileSync(otherPath, "utf8"), diskText);
      } finally {
        response.dispose();
      }
    });
  }

  it("does not roll back a later user edit when a pending save fails", async (t) => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const loaded = await TextBuffer.load(otherPath);
    t.mock.method(TextBuffer, "load", async () => loaded);
    const pending = deferred();
    t.mock.method(loaded, "save", () => pending.promise);
    const rename = apply.execute(edits().edits);
    await conditionPromise(() => loaded.save.mock.callCount() > 0);
    editor.getBuffer().append(" by hand");
    pending.reject(new Error("save failed"));
    await assert.rejects(
      rename,
      (error) => error instanceof Error && /prevented rollback/.test(error.message),
    );
    assert.equal(editor.getText(), "new text by hand");
    assert.equal(loaded.isDestroyed(), true);
    assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
  });

  it("releases a loaded buffer if applying its edits fails before checkpoint ownership transfers", async (t) => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const loaded = await TextBuffer.load(otherPath);
    t.mock.method(TextBuffer, "load", async () => loaded);
    t.mock.method(loaded, "destroy");
    t.mock.method(apply, "applyEditsToBuffer", () => {
      throw new Error("Controlled edit failure");
    });
    try {
      await assert.rejects(
        apply.execute(new Map([[otherPath, []]])),
        (error) => error instanceof Error && error.message === "Controlled edit failure",
      );
      assert.equal(loaded.destroy.mock.callCount(), 1);
      assert.equal(fs.readFileSync(otherPath, "utf8"), "old target");
    } finally {
      if (!loaded.isDestroyed()) loaded.destroy();
    }
  });
});
