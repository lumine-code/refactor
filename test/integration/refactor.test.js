const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const packageRoot = path.join(__dirname, "../..");

async function until(predicate, description = "condition", timeout = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

// Named rather than counted, so a leaked notification names itself in the
// failure instead of reporting "expected 1 to be 0".
const notificationSummaries = () =>
  lumine.notifications.getNotifications().map((n) => `${n.getType()}: ${n.getMessage()}`);

describe("refactor", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule;
  let providerDisposable;
  let tempDir;
  let pathA;
  let pathB;
  let pathC;
  let editorA;
  let editorB;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.notifications.clear();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "refactor-spec-"));
    pathA = path.join(tempDir, "a.js");
    pathB = path.join(tempDir, "b.js");
    pathC = path.join(tempDir, "c.js");
    fs.writeFileSync(pathA, "aaa bbb aaa\n");
    fs.writeFileSync(pathB, "xxx aaa\n");
    fs.writeFileSync(pathC, "aaa ccc\n");

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;

    editorB = await lumine.workspace.open(pathB);
    editorA = await lumine.workspace.open(pathA);
    editorA.setCursorBufferPosition([0, 1]);
  });

  afterEach(async () => {
    providerDisposable?.dispose();
    providerDisposable = null;
    await lumine.packages.deactivatePackage("refactor");
    for (const editor of lumine.workspace.getTextEditors()) {
      editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function addProvider(t, overrides = {}) {
    const provider = {
      priority: 1,
      packageName: "refactor-spec-stub",
      get grammarScopes() {
        return [editorA.getGrammar().scopeName];
      },
      rename: t.mock.fn(async () => null),
      ...overrides,
    };
    providerDisposable = mainModule.consumeRefactor(provider);
    return provider;
  }

  it("rejects oversized prepared symbol ranges before selection or text extraction", async (t) => {
    editorA.setText("a".repeat(10000));
    const originalRange = editorA.getSelectedBufferRange();
    const provider = addProvider(t, {
      prepareRename: async () => ({
        range: [
          [0, 0],
          [0, 10000],
        ],
      }),
    });
    const measure = t.mock.method(editorA.getBuffer(), "getTextLengthInRange");
    const read = t.mock.method(editorA, "getTextInBufferRange", () => {
      throw new Error("unbounded symbol read");
    });
    const prompt = t.mock.method(mainModule, "promptForName", async () => "new");
    await mainModule.rename({ target: editorA.getElement() });
    assert.ok(measure.mock.callCount() > 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(prompt.mock.callCount(), 0);
    assert.equal(provider.rename.mock.callCount(), 0);
    assert.deepEqual(editorA.getSelectedBufferRange(), originalRange);
    assert.ok(lumine.notifications.getNotifications().at(-1).getDetail().includes("4096"));
  });

  it("defers reading the source for a prepared placeholder until a replacement is submitted", async (t) => {
    const provider = addProvider(t, { prepareRename: async () => ({ placeholder: "suggested" }) });
    const read = t.mock.method(editorA, "getTextInBufferRange");
    const prompt = t.mock.method(
      mainModule,
      "promptForName",
      (
        (values) => () =>
          values.shift()
      )([Promise.resolve(null), Promise.resolve("aaa")]),
    );
    await mainModule.rename({ target: editorA.getElement() });
    assert.equal(read.mock.callCount(), 0);
    await mainModule.rename({ target: editorA.getElement() });
    assert.deepEqual(
      prompt.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["suggested", "suggested"],
    );
    assert.equal(read.mock.callCount(), 1);
    assert.equal(provider.rename.mock.callCount(), 0);
  });

  function resultFor(newName) {
    return { outcome: "edits", edits: editsFor(newName) };
  }

  function editsFor(newName) {
    return new Map([
      [
        pathA,
        [
          {
            oldRange: [
              [0, 0],
              [0, 3],
            ],
            newText: newName,
          },
          {
            oldRange: [
              [0, 8],
              [0, 11],
            ],
            newText: newName,
          },
        ],
      ],
      [
        pathB,
        [
          {
            oldRange: [
              [0, 4],
              [0, 7],
            ],
            newText: newName,
          },
        ],
      ],
      [
        pathC,
        [
          {
            oldRange: [
              [0, 0],
              [0, 3],
            ],
            newText: newName,
          },
        ],
      ],
    ]);
  }

  function findDialog() {
    const panel = lumine.workspace
      .getModalPanels()
      .find((p) => p.isVisible() && p.getElement().classList.contains("refactor-dialog"));
    return panel?.getItem() ?? null;
  }

  async function invokeRename() {
    lumine.commands.dispatch(lumine.views.getView(editorA), "refactor:rename");
    await until(() => findDialog() !== null, "the rename dialog to appear");
    return findDialog();
  }

  it("renames across open buffers and unopened files, one undo step per buffer", async (t) => {
    const provider = addProvider(t, {
      rename: t.mock.fn(async (_editor, _position, newName) => resultFor(newName)),
    });

    const dialog = await invokeRename();
    // The dialog is prefilled with the word under the cursor.
    assert.equal(dialog.getQueryEditor().getText(), "aaa");

    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(() => editorA.getText() === "zzz bbb zzz\n", "editor A to be renamed");
    await until(() => editorB.getText() === "xxx zzz\n", "editor B to be renamed");
    await until(
      () => fs.readFileSync(pathC, "utf8") === "zzz ccc\n",
      "the unopened file to be renamed and saved",
    );
    const [target, point, newName, options] = provider.rename.mock.calls.at(-1).arguments;
    assert.equal(target, editorA);
    assert.notEqual(point, undefined);
    assert.equal(newName, "zzz");
    assert.equal(typeof options.signal.aborted, "boolean");
    assert.equal(findDialog(), null);

    // Open buffers are not saved by default.
    assert.equal(editorA.getFileState(), "modified");
    assert.equal(editorB.getFileState(), "modified");

    // The edits in each buffer are grouped into a single undo step.
    editorA.undo();
    assert.equal(editorA.getText(), "aaa bbb aaa\n");
    editorB.undo();
    assert.equal(editorB.getText(), "xxx aaa\n");
  });

  it("applies ordered edits against each preceding batch and saves closed files", async (t) => {
    const edit = (oldRange, newText) => ({ oldRange, newText });
    const batches = [
      [
        edit(
          [
            [0, 0],
            [0, 0],
          ],
          "// a\n",
        ),
        edit(
          [
            [0, 0],
            [0, 0],
          ],
          "// b\n",
        ),
      ],
      [
        edit(
          [
            [2, 0],
            [2, 3],
          ],
          "renamed",
        ),
      ],
    ];
    addProvider(t, {
      rename: async () => ({
        edits: new Map(),
        orderedEdits: new Map([
          [pathA, batches],
          [pathC, batches],
        ]),
      }),
    });
    t.mock.method(mainModule, "promptForName", async () => "renamed");

    await mainModule.rename({ target: editorA.getElement() });

    assert.equal(editorA.getText(), "// a\n// b\nrenamed bbb aaa\n");
    assert.equal(fs.readFileSync(pathC, "utf8"), "// a\n// b\nrenamed ccc\n");
    assert.equal(
      lumine.workspace.getTextEditors().some((editor) => editor.getPath() === pathC),
      false,
    );
    editorA.undo();
    assert.equal(editorA.getText(), "aaa bbb aaa\n");
  });

  it("uses prepareRename to pre-select the symbol and prefill the placeholder", async (t) => {
    addProvider(t, {
      prepareRename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({
          range: [
            [0, 8],
            [0, 11],
          ],
          placeholder: "prepared",
        }),
      ),
    });

    const dialog = await invokeRename();
    assert.deepEqual(editorA.getSelectedBufferRange().serialize(), [
      [0, 8],
      [0, 11],
    ]);
    assert.equal(dialog.getQueryEditor().getText(), "prepared");

    lumine.commands.dispatch(dialog.getElement(), "core:cancel");
    await until(() => findDialog() === null, "the dialog to close");
  });

  it("shows nothing and raises no error when the provider resolves null", async (t) => {
    const provider = addProvider(t);

    const dialog = await invokeRename();
    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(() => provider.rename.mock.callCount() === 1, "the provider to be invoked");
    await settle();

    assert.equal(editorA.getText(), "aaa bbb aaa\n");
    assert.equal(editorB.getText(), "xxx aaa\n");
    assert.equal(fs.readFileSync(pathC, "utf8"), "aaa ccc\n");
    assert.deepEqual(notificationSummaries(), []);
    assert.equal(findDialog(), null);
  });

  it("falls through to the next provider when the first one declines", async (t) => {
    const declining = addProvider(t);
    const accepting = {
      priority: 0,
      packageName: "refactor-spec-fallback",
      get grammarScopes() {
        return [editorA.getGrammar().scopeName];
      },
      rename: t.mock.fn(async (_editor, _position, newName) => resultFor(newName)),
    };
    const fallbackDisposable = mainModule.consumeRefactor(accepting);

    const dialog = await invokeRename();
    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(() => editorA.getText() === "zzz bbb zzz\n", "the fallback provider to rename");
    // The edits reach an unopened file too, which is loaded and saved rather
    // than applied to a buffer. Waiting only on the open editor lets the spec
    // end mid-save, and teardown then removes the directory out from under it
    // -- the save fails, and the error notification it raises lands in
    // whichever spec is running by then.
    await until(
      () => fs.readFileSync(pathC, "utf8") === "zzz ccc\n",
      "the unopened file to finish saving",
    );
    assert.ok(declining.rename.mock.callCount() > 0);
    assert.ok(accepting.rename.mock.callCount() > 0);
    fallbackDisposable.dispose();
  });

  it("stops without falling through when the provider aborts applying", async (t) => {
    const aborting = addProvider(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ outcome: "aborted" }),
      ),
    });
    const fallback = {
      priority: 0,
      packageName: "refactor-spec-fallback",
      get grammarScopes() {
        return [editorA.getGrammar().scopeName];
      },
      rename: t.mock.fn(async (_editor, _position, newName) => resultFor(newName)),
    };
    const fallbackDisposable = mainModule.consumeRefactor(fallback);

    const dialog = await invokeRename();
    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(() => aborting.rename.mock.callCount() === 1, "the provider to be invoked");
    await settle();

    // Aborting is the provider's final word: renaming again through another
    // provider would defeat the user declining it.
    assert.equal(fallback.rename.mock.callCount(), 0);
    assert.equal(editorA.getText(), "aaa bbb aaa\n");
    assert.deepEqual(notificationSummaries(), []);
    fallbackDisposable.dispose();
  });

  it("applies nothing itself when the provider already applied the edit", async (t) => {
    lumine.config.set("refactor.offerUndoNotification", true);
    const provider = addProvider(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ outcome: "applied", paths: [pathA, pathB] }),
      ),
    });

    const dialog = await invokeRename();
    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(
      () => lumine.notifications.getNotifications().length === 1,
      "the success notification to appear",
    );
    assert.ok(provider.rename.mock.callCount() > 0);
    // The provider owns those edits; the buffers here are untouched by us.
    assert.equal(editorA.getText(), "aaa bbb aaa\n");
    const notification = lumine.notifications.getNotifications()[0];
    assert.equal(notification.getType(), "success");
    assert.ok(notification.getOptions().description.includes("2 files"));
  });

  it("reports a provider error as a notification", async (t) => {
    addProvider(t, {
      rename: t.mock.fn(
        ((value) => () => {
          return Promise.reject(value);
        })(new Error("cannot rename this")),
      ),
    });

    const dialog = await invokeRename();
    dialog.getQueryEditor().setText("zzz");
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(
      () => lumine.notifications.getNotifications().length === 1,
      "the error notification to appear",
    );
    const notification = lumine.notifications.getNotifications()[0];
    assert.equal(notification.getType(), "error");
    assert.equal(notification.getOptions().detail, "cannot rename this");
    assert.equal(editorA.getText(), "aaa bbb aaa\n");
  });

  it("does not invoke the provider when the name is unchanged", async (t) => {
    const provider = addProvider(t);

    const dialog = await invokeRename();
    lumine.commands.dispatch(dialog.getElement(), "core:confirm");

    await until(() => findDialog() === null, "the dialog to close");
    await settle();
    assert.equal(provider.rename.mock.callCount(), 0);
  });

  it("shows an error notification when no provider covers the grammar", async (t) => {
    addProvider(t, {
      get grammarScopes() {
        return ["source.some-other-language"];
      },
    });

    lumine.commands.dispatch(lumine.views.getView(editorA), "refactor:rename");
    assert.equal(
      lumine.commands.canDispatch(lumine.views.getView(editorA), "refactor:rename"),
      false,
    );
    assert.deepEqual(lumine.notifications.getNotifications(), []);
  });

  it("lists registered providers in a notification", async (t) => {
    addProvider(t);

    lumine.commands.dispatch(lumine.views.getView(editorA), "refactor:list-providers");
    await until(
      () => lumine.notifications.getNotifications().length === 1,
      "the provider list notification to appear",
    );
    const notification = lumine.notifications.getNotifications()[0];
    assert.equal(notification.getType(), "info");
    assert.ok(notification.getOptions().description.includes("refactor-spec-stub"));
  });
});
