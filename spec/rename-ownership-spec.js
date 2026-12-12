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

  function provide(overrides = {}) {
    const provider = {
      grammarScopes: [editor.getGrammar().scopeName],
      rename: jasmine.createSpy("rename").and.resolveTo(null),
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
    await conditionPromise(() => provider.rename.calls.count() === 1);
    return { pending };
  }

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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

  it("retires an in-flight rename when the source becomes read-only", async () => {
    const response = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename readonly wait").and.returnValue(response.promise),
    });
    const { pending } = await confirm(provider);
    editor.setReadOnly(true);
    response.resolve(edits());
    await pending;
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("rejects an entire edit set before changing any read-only target", async () => {
    const other = await lumine.workspace.open(otherPath);
    other.setReadOnly(true);
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    await expectAsync(apply.execute(edits().edits)).toBeRejectedWith(
      jasmine.objectContaining({ name: "AbortError" }),
    );
    expect(editor.getText()).toBe("old text");
    expect(other.getText()).toBe("old target");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("keeps distinct drafts for one path separate and uses the invoking buffer for its own edit", async () => {
    const workspace = lumine.workspace;
    const secondWindow = await workspace.openEditorWindow({ show: false });
    const draft = workspace.buildTextEditor({
      buffer: new TextBuffer({ filePath, text: "old remote draft" }),
    });
    secondWindow.getEditorContainer().getActivePane().addItem(draft);
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const fileEdits = new Map([[filePath, edits().edits.get(filePath)]]);
    const scan = spyOn(workspace, "getTextEditors").and.callThrough();
    const lookup = spyOn(workspace, "getTextEditorsForPath").and.callThrough();
    const load = spyOn(TextBuffer, "load").and.callThrough();

    const ordinary = await apply.execute(fileEdits, { window: secondWindow });
    try {
      expect(editor.getText()).toBe("new text");
      expect(draft.getText()).toBe("old remote draft");
      await ordinary.revert();
    } finally {
      ordinary.dispose();
    }

    const invoked = await apply.execute(fileEdits, { sourceEditor: draft, window: secondWindow });
    invoked.dispose();
    expect(draft.getText()).toBe("new remote draft");
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(filePath, "utf8")).toBe("old text");
    expect(scan).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledOnceWith(filePath, { exact: true });
    expect(load).not.toHaveBeenCalled();
  });

  it("does not recreate a prompt when preparation completes after deactivation", async () => {
    const prepared = deferred();
    provide({ prepareRename: () => prepared.promise });
    spyOn(mainModule, "promptForName").and.callThrough();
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
    expect(mainModule.promptForName).not.toHaveBeenCalled();
    mainModule.dialog?.finish(null);
    await pending;
  });

  it("settles a pending prompt when its package is deactivated", async () => {
    provide();
    let settled = false;
    const pending = mainModule.rename().then(() => {
      settled = true;
    });
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const oldDialog = mainModule.dialog;
    await lumine.packages.deactivatePackage("refactor");
    await flush();
    expect(settled).toBe(true);
    oldDialog.finish(null);
    await pending;
  });

  it("settles a superseded prompt without hiding or changing the newer prompt", async () => {
    provide();
    let settled = false;
    const first = mainModule.rename().then(() => {
      settled = true;
    });
    await conditionPromise(() => mainModule.dialog?.inputDialogHost.isVisible());
    const oldResolve = mainModule.dialog.resolve;
    editor.setCursorBufferPosition([0, 5]);
    const second = mainModule.rename();
    await flush();
    expect(settled).toBe(true);
    expect(mainModule.dialog.inputDialogHost.isVisible()).toBe(true);
    expect(mainModule.dialog.inputDialog.getQuery()).toBe("text");
    oldResolve?.(null);
    mainModule.dialog.finish(null);
    await Promise.all([first, second]);
  });

  it("does not retire a newer activation's reused provider when an old manual lease is disposed", async () => {
    const provider = {
      grammarScopes: [editor.getGrammar().scopeName],
      rename: jasmine.createSpy("rename").and.resolveTo(null),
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
    expect(mainModule.providers).toContain(provider);
    expect(mainModule.renameRequest).toBe(request);
    expect(mainModule.dialog.inputDialogHost.isVisible()).toBe(true);
    mainModule.dialog.finish(null);
    await pending;
  });

  it("ignores a provider edit result returned after deactivation", async () => {
    const result = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    await lumine.packages.deactivatePackage("refactor");
    result.resolve(edits());
    await pending;
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("does not overwrite source text edited while a provider response is pending", async () => {
    const result = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    editor.setText("User changed the text");
    result.resolve(edits());
    await pending;
    expect(editor.getText()).toBe("User changed the text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("rejects a withdrawn provider's pending edit result", async () => {
    const result = deferred();
    const dispose = jasmine.createSpy("dispose");
    const { provider, edge } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    edge.dispose();
    result.resolve({ ...edits(), dispose });
    await pending;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("releases the result once when a provider retires between resolution and delivery", async () => {
    const result = deferred();
    const dispose = jasmine.createSpy("dispose");
    const { provider, edge } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    result.resolve({ ...edits(), dispose });
    queueMicrotask(() => edge.dispose());
    await pending;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  for (const [context, change] of [
    ["path", (target) => target.getBuffer().setPath(path.join(directory, "changed.txt"))],
    ["cursor", (target) => target.setCursorBufferPosition([0, 5])],
    ["destroyed editor", (target) => target.destroy()],
  ]) {
    it(`does not open a prompt after preparation outlives its ${context} context`, async () => {
      const prepared = deferred();
      provide({ prepareRename: () => prepared.promise });
      spyOn(mainModule, "promptForName").and.resolveTo(null);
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
      expect(failure).toBeUndefined();
      expect(mainModule.promptForName).not.toHaveBeenCalled();
    });
  }

  it("suppresses retired provider errors rather than posting a late notification", async () => {
    const result = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    await lumine.packages.deactivatePackage("refactor");
    spyOn(lumine.notifications, "addError").and.callThrough();
    result.reject(new Error("Retired provider failed"));
    await pending;
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("does not post an obsolete provider error after the source text changes", async () => {
    const result = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(result.promise),
    });
    const { pending } = await confirm(provider);
    editor.setText("User changed the source");
    spyOn(lumine.notifications, "addError").and.callThrough();
    result.reject(new Error("Old symbol request failed"));
    await pending;
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("User changed the source");
  });

  it("abandons loaded-file edits without touching any target when loading outlives deactivation", async () => {
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    spyOn(TextBuffer, "load").and.callFake((target) =>
      target === otherPath ? gate.promise : load(target),
    );
    const { provider } = provide({ rename: jasmine.createSpy("rename").and.resolveTo(edits()) });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.calls.count() > 0);
    expect(editor.getText()).toBe("old text");
    await lumine.packages.deactivatePackage("refactor");
    gate.resolve(loaded);
    await pending;
    await conditionPromise(() => loaded.isDestroyed());
    expect(editor.getText()).toBe("old text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("preserves provider-owned applied edits without applying them a second time", async () => {
    lumine.config.set("refactor.offerUndoNotification", true);
    const dispose = jasmine.createSpy("dispose");
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.callFake(() => {
        editor.setText("Provider already applied its rename");
        return Promise.resolve({ outcome: "applied", paths: [filePath], dispose });
      }),
    });
    const { pending } = await confirm(provider);
    await pending;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("Provider already applied its rename");
    expect(
      lumine.notifications.getNotifications().some((item) => item.getType() === "success"),
    ).toBe(true);
  });

  it("leaves user changes in another target alone while unopened files are still loading", async () => {
    const targetPath = path.join(directory, "open-target.txt");
    fs.writeFileSync(targetPath, "old target");
    const targetEditor = await lumine.workspace.open(targetPath);
    lumine.workspace.paneForItem(editor).activateItem(editor);
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    spyOn(TextBuffer, "load").and.callFake((target) =>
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
    const { provider } = provide({ rename: jasmine.createSpy("rename").and.resolveTo(result) });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.calls.count() > 0);
    targetEditor.setText("User changed this target");
    gate.resolve(loaded);
    await pending;
    expect(editor.getText()).toBe("old text");
    expect(targetEditor.getText()).toBe("User changed this target");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
    expect(loaded.isDestroyed()).toBe(true);
  });

  for (const change of ["text", "path"]) {
    it(`rejects a target whose ${change} changed and returned during preparation`, async () => {
      const apply = require(path.join(packagePath, "lib/apply-edits"));
      const buffer = editor.getBuffer();
      const loaded = await TextBuffer.load(otherPath);
      const gate = deferred();
      spyOn(TextBuffer, "load").and.returnValue(gate.promise);
      const textChanges = spyOn(buffer, "onDidChange").and.callThrough();
      const pathChanges = spyOn(buffer, "onDidChangePath").and.callThrough();
      const pending = apply.execute(edits().edits);
      try {
        expect(textChanges).not.toHaveBeenCalled();
        expect(pathChanges).not.toHaveBeenCalled();
        if (change === "text") {
          buffer.setText("user edit");
          expect(buffer.undo()).toBeTrue();
        } else {
          buffer.setPath(`${filePath}.moved`);
          buffer.setPath(filePath);
        }
        expect(buffer.getText()).toBe("old text");
        expect(buffer.getPath()).toBe(filePath);

        gate.resolve(loaded);
        await expectAsync(pending).toBeRejectedWith(
          jasmine.objectContaining({ name: "AbortError" }),
        );
        expect(buffer.getText()).toBe("old text");
        expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
        expect(loaded.isDestroyed()).toBeTrue();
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
      await expectAsync(apply.execute(edits().edits)).toBeRejectedWith(
        jasmine.objectContaining({ name: "AbortError" }),
      );
      expect(updated).toBeTrue();
      expect(editor.getText()).toBe("old text");
      expect(other.getText()).toBe("changed by an observer");
      expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
    } finally {
      subscription.dispose();
    }
  });

  it("does not save an isolated loaded buffer over a target opened while loading", async () => {
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    const load = TextBuffer.load.bind(TextBuffer);
    spyOn(TextBuffer, "load").and.callFake((target) =>
      target === otherPath ? gate.promise : load(target),
    );
    const { provider } = provide({ rename: jasmine.createSpy("rename").and.resolveTo(edits()) });
    const { pending } = await confirm(provider);
    await conditionPromise(() => TextBuffer.load.calls.count() > 0);
    TextBuffer.load.and.callThrough();
    const newEditor = await lumine.workspace.open(otherPath);
    newEditor.setText("New open editor text");
    gate.resolve(loaded);
    await pending;
    expect(editor.getText()).toBe("old text");
    expect(newEditor.getText()).toBe("New open editor text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
    expect(loaded.isDestroyed()).toBe(true);
  });

  it("revalidates the same buffer when its original view closes during another target's load", async () => {
    const workspace = lumine.workspace;
    const sibling = editor.copy();
    workspace.paneForItem(editor).splitRight({ items: [sibling], activate: false });
    const buffer = editor.getBuffer();
    const loaded = await TextBuffer.load(otherPath);
    const gate = deferred();
    spyOn(TextBuffer, "load").and.returnValue(gate.promise);
    const lookup = spyOn(workspace, "getTextEditorsForBuffer").and.callThrough();
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const pending = apply.execute(edits().edits, { window: workspace.getMainWindow() });
    try {
      expect(TextBuffer.load).toHaveBeenCalledOnceWith(otherPath);
      editor.destroy();
      expect(sibling.getBuffer()).toBe(buffer);
      gate.resolve(loaded);
      const response = await pending;
      response.dispose();

      expect(lookup).toHaveBeenCalledOnceWith(buffer);
      expect(sibling.getText()).toBe("new text");
      expect(fs.readFileSync(otherPath, "utf8")).toBe("new target");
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
    await expectAsync(apply.execute(edits().edits)).toBeRejectedWithError(
      /Another edit interrupted/,
    );
    expect(editor.getText()).toBe("new text by hand");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
    editor.undo();
    expect(editor.getText()).toBe("new text");
  });

  it("compensates a previous undo when its listener edits the next target", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    const listener = editor.getBuffer().onDidChangeText(() => {
      listener.dispose();
      other.getBuffer().append(" by hand");
    });
    expect(await response.revert()).toBeFalse();
    expect(editor.getText()).toBe("new text");
    expect(other.getText()).toBe("new target by hand");
  });

  it("compensates earlier buffers and propagates an exception during undo", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    spyOn(other.getBuffer(), "revertToCheckpoint").and.throwError("undo failed");
    await expectAsync(response.revert()).toBeRejectedWithError("undo failed");
    expect(editor.getText()).toBe("new text");
    expect(other.getText()).toBe("new target");
  });

  it("reports an incomplete undo rather than compensating over a new edit", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    const response = await apply.execute(edits().edits);
    const listener = other.getBuffer().onDidChangeText(() => {
      listener.dispose();
      editor.getBuffer().append(" by hand");
    });
    await expectAsync(response.revert()).toBeRejectedWithError(/incomplete[\s\S]*origin\.txt/);
    expect(editor.getText()).toBe("old text by hand");
    expect(other.getText()).toBe("new target");
  });

  it("reports every file that failed to save during undo", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const other = await lumine.workspace.open(otherPath);
    lumine.config.set("refactor.saveAfterEditInOpenBuffers", true);
    const response = await apply.execute(edits().edits);
    spyOn(editor, "save").and.rejectWith(new Error("first save"));
    spyOn(other, "save").and.rejectWith(new Error("second save"));
    await expectAsync(response.revert()).toBeRejectedWithError(
      /incomplete[\s\S]*origin\.txt: first save[\s\S]*closed\.txt: second save/,
    );
    expect(fs.readFileSync(filePath, "utf8")).toBe("new text");
    expect(fs.readFileSync(otherPath, "utf8")).toBe("new target");
  });

  it("retires an unresponsive provider on unload and allows new renames after cancellation", async () => {
    const held = deferred();
    const { provider } = provide({
      rename: jasmine.createSpy("rename").and.returnValue(held.promise),
    });
    const { pending } = await confirm(provider);
    const signal = provider.rename.calls.first().args[3].signal;
    const closing = new AbortController();
    try {
      await mainModule.prepareToUnloadWindow(closing.signal);
      expect(signal.aborted).toBeTrue();
      await pending;
      await mainModule.rename();
      expect(provider.rename).toHaveBeenCalledTimes(1);
      closing.abort();
      spyOn(mainModule, "promptForName").and.resolveTo("other");
      provider.rename.and.resolveTo({ outcome: "aborted" });
      await mainModule.rename();
      expect(provider.rename).toHaveBeenCalledTimes(2);
    } finally {
      closing.abort();
      held.resolve(null);
    }
  });

  it("drains rename and undo writes and blocks undo until the close is cancelled", async () => {
    lumine.config.set("refactor.offerUndoNotification", true);
    const loaded = await TextBuffer.load(otherPath);
    spyOn(TextBuffer, "load").and.resolveTo(loaded);
    const save = loaded.save.bind(loaded);
    const gate = deferred(),
      undoGate = deferred();
    const saving = spyOn(loaded, "save").and.callFake(async () => {
      await (saving.calls.count() === 1 ? gate : undoGate).promise;
      return save();
    });
    const { provider } = provide({ rename: jasmine.createSpy("rename").and.resolveTo(edits()) });
    const closing = new AbortController(),
      retry = new AbortController();
    let notification;
    try {
      const { pending } = await confirm(provider);
      await conditionPromise(() => saving.calls.any());
      let drained = false;
      const ready = mainModule.prepareToUnloadWindow(closing.signal).then(() => (drained = true));
      await flush();
      expect(drained).toBeFalse();
      gate.resolve();
      await Promise.all([pending, ready]);
      notification = lumine.notifications
        .getNotifications()
        .find((item) => item.getOptions().buttons?.[0]?.text === "Undo");
      const undo = notification.getOptions().buttons[0].onDidClick;
      await undo();
      expect(editor.getText()).toBe("new text");
      expect(saving).toHaveBeenCalledTimes(1);

      closing.abort();
      const reverting = undo();
      await conditionPromise(() => saving.calls.count() === 2);
      drained = false;
      const done = mainModule.prepareToUnloadWindow(retry.signal).then(() => (drained = true));
      await flush();
      expect(drained).toBeFalse();
      undoGate.resolve();
      await Promise.all([reverting, done]);
      expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
      expect(loaded.isDestroyed()).toBeTrue();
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
      expect(response.revert()).toBe(undo);
      expect(await undo).toBeTrue();
      expect(editor.getText()).toBe("old text");
      expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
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
        expect(await response.revert()).toBeFalse();
        expect(editor.getText()).toBe("new text");
        if (other)
          expect(other.getText()).toBe(change === "edited" ? "new target by hand" : "new target");
        expect(fs.readFileSync(otherPath, "utf8")).toBe(diskText);
      } finally {
        response.dispose();
      }
    });
  }

  it("does not roll back a later user edit when a pending save fails", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const loaded = await TextBuffer.load(otherPath);
    spyOn(TextBuffer, "load").and.resolveTo(loaded);
    const pending = deferred();
    spyOn(loaded, "save").and.returnValue(pending.promise);
    const rename = apply.execute(edits().edits);
    await conditionPromise(() => loaded.save.calls.any());
    editor.getBuffer().append(" by hand");
    pending.reject(new Error("save failed"));
    await expectAsync(rename).toBeRejectedWithError(/prevented rollback/);
    expect(editor.getText()).toBe("new text by hand");
    expect(loaded.isDestroyed()).toBeTrue();
    expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
  });

  it("releases a loaded buffer if applying its edits fails before checkpoint ownership transfers", async () => {
    const apply = require(path.join(packagePath, "lib/apply-edits"));
    const loaded = await TextBuffer.load(otherPath);
    spyOn(TextBuffer, "load").and.resolveTo(loaded);
    spyOn(loaded, "destroy").and.callThrough();
    spyOn(apply, "applyEditsToBuffer").and.throwError("Controlled edit failure");
    try {
      await expectAsync(apply.execute(new Map([[otherPath, []]]))).toBeRejectedWithError(
        "Controlled edit failure",
      );
      expect(loaded.destroy).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(otherPath, "utf8")).toBe("old target");
    } finally {
      if (!loaded.isDestroyed()) loaded.destroy();
    }
  });
});
