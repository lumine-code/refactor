const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("rename prompts in editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("refactor");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("refactor");
    await lumine.workspace.discardEditorWindows();
  });
  it("keeps two pending renames owned by their invoking windows", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    first.setText("alpha");
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    second.setText("beta");
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const main = lumine.packages.getActivePackage("refactor").mainModule;
    const provider = main.consumeRefactor({
      grammarScopes: [first.getGrammar().scopeName],
      rename: () => null,
    });
    const localPending = lumine.commands.dispatch(first.getElement(), "refactor:rename");
    await conditionPromise(() =>
      main.dialogs.get(workspace.getMainWindow())?.dialog.inputDialogHost.isVisible(),
    );
    const remotePending = lumine.commands.dispatch(second.getElement(), "refactor:rename");
    await conditionPromise(() => main.dialogs.get(extra)?.dialog.inputDialogHost.isVisible());
    const local = main.dialogs.get(workspace.getMainWindow()).dialog;
    const remote = main.dialogs.get(extra).dialog;
    assert.equal(local.inputDialogHost.isVisible(), true);
    assert.equal(remote.inputDialog.getElement().ownerDocument, extra.getDocument());
    assert.equal(local.inputDialog.getQuery(), "alpha");
    assert.equal(remote.inputDialog.getQuery(), "beta");
    remote.finish(null);
    await remotePending;
    assert.equal(local.inputDialogHost.isVisible(), true);
    local.finish(null);
    await localPending;
    provider.dispose();
  });
});
