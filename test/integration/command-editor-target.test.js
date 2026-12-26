const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    if (!(typeof lumine.shell[method]?.mock?.callCount === "function"))
      t.mock.method(lumine.shell, method, async () => {});
  if (!(typeof lumine.application.openWindow?.mock?.callCount === "function"))
    t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Refactor command editor targets", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, first, second, third, firstPane, scratch, temporary, lease, provider;
  beforeEach(async (t) => {
    if (lumine.packages.isPackageLoaded("refactor"))
      await lumine.packages.unloadPackage("refactor");
    temporary = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "refactor-target-")));
    for (const name of ["first.txt", "second.txt", "third.txt"])
      fs.writeFileSync(path.join(scratch, name), "alpha\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open(path.join(scratch, "first.txt"));
    firstPane = lumine.workspace.paneForItem(first);
    firstPane.splitRight();
    second = await lumine.workspace.open(path.join(scratch, "second.txt"));
    for (const editor of [first, second]) editor.setCursorBufferPosition([0, 2]);
    firstPane.activate();
    main = (await lumine.packages.activatePackage("refactor")).mainModule;
    provider = {
      grammarScopes: [first.getGrammar().scopeName],
      rename: t.mock.fn(async (editor, _position, name) => ({
        edits: new Map([
          [
            editor.getPath(),
            [
              {
                oldRange: [
                  [0, 0],
                  [0, 5],
                ],
                newText: name,
              },
            ],
          ],
        ]),
      })),
    };
  });
  afterEach(async () => {
    lease?.dispose();
    lease = null;
    if (lumine.packages.isPackageLoaded("refactor"))
      await lumine.packages.unloadPackage("refactor");
    first?.destroy();
    second?.destroy();
    third?.destroy();
    third = null;
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(scratch)) !== temporary ||
      !path.basename(scratch).startsWith("refactor-target-")
    )
      throw new Error("Refactor fixture cleanup escaped its private temporary root");
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  function provide() {
    lease = lumine.packages.serviceHub.provide("refactor.provider", "1.0.0", provider);
  }
  async function rename(target) {
    const pending = lumine.commands.dispatch(target.getElement(), "refactor:rename");
    await conditionPromise(() => main.dialog?.inputDialogHost.isVisible());
    main.dialog.inputDialog.setQuery("omega");
    lumine.commands.dispatch(main.dialog.inputDialog.getElement(), "core:confirm");
    await pending;
  }
  it("renames the inactive split editor that invoked the command", async () => {
    provide();
    assert.equal(lumine.workspace.getActiveTextEditor(), first);
    await rename(second);
    assert.equal(provider.rename.mock.calls.at(-1).arguments[0], second);
    assert.equal(second.getText(), "omega\n");
    assert.equal(first.getText(), "alpha\n");
  });
  it("keeps ordinary active-editor renaming", async () => {
    provide();
    await rename(first);
    assert.equal(provider.rename.mock.calls.at(-1).arguments[0], first);
    assert.equal(first.getText(), "omega\n");
    assert.equal(second.getText(), "alpha\n");
  });
  it("renames the active document when invoked from another focused surface", async () => {
    provide();
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await rename({ getElement: () => button });
      assert.equal(provider.rename.mock.calls.at(-1).arguments[0], first);
      assert.equal(first.getText(), "omega\n");
    } finally {
      button.remove();
    }
  });
  it("disables a menu rename with multiple cursors", async (t) => {
    provide();
    const target = first.getElement();
    assert.equal(lumine.commands.canDispatch(target, "refactor:rename"), true);
    first.addCursorAtBufferPosition([0, 4]);
    const snapshots = t.mock.method(first, "getSelections");
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    await lumine.commands.dispatch(lumine.workspace.getElement(), "refactor:rename");
    assert.equal(lumine.commands.canDispatch(target, "refactor:rename"), false);
    assert.equal(warn.mock.callCount(), 0);

    const abortKeyBinding = t.mock.fn();
    await main.rename({ target, abortKeyBinding });
    assert.equal(abortKeyBinding.mock.callCount(), 1);
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments),
      [["Rename requires a single cursor or selection."]],
    );
    assert.equal(snapshots.mock.callCount(), 0);
    assert.equal(provider.rename.mock.callCount(), 0);
  });
  it("retires an unconfirmed request when another unrelated editor becomes active", async () => {
    let finish;
    provider.prepareRename = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    provide();
    const pending = lumine.commands.dispatch(second.getElement(), "refactor:rename");
    await conditionPromise(() => typeof finish === "function");
    third = await lumine.workspace.open(path.join(scratch, "third.txt"));
    finish({
      range: [
        [0, 0],
        [0, 5],
      ],
      placeholder: "alpha",
    });
    await pending;
    assert.equal(main.dialog?.inputDialogHost.isVisible() ?? false, false);
    assert.equal(provider.rename.mock.callCount(), 0);
    assert.equal(first.getText(), "alpha\n");
    assert.equal(second.getText(), "alpha\n");
  });
});
