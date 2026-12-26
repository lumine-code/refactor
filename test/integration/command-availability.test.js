const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("rename provider availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  it("uses target grammar metadata without requesting rename or initializing dialogs", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const main = (await lumine.packages.activatePackage("refactor")).mainModule;
    const editor = await lumine.workspace.open();
    editor.setText("alpha\nbeta");
    const target = editor.getElement();
    const available = () => lumine.commands.canDispatch(target, "refactor:rename");
    const provider = {
      grammarScopes: [editor.getGrammar().scopeName],
      rename: t.mock.fn(),
      prepareRename: t.mock.fn(),
    };
    try {
      assert.equal(available(), false);
      const edge = main.consumeRefactor(provider);
      assert.equal(available(), true);
      assert.equal(main.dialogs.size, 0);
      assert.equal(provider.prepareRename.mock.callCount(), 0);
      assert.equal(provider.rename.mock.callCount(), 0);
      editor.addCursorAtBufferPosition([1, 0]);
      assert.equal(available(), false);
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 0],
      ]);
      edge.dispose();
      assert.equal(available(), false);
    } finally {
      editor.destroy();
      await lumine.packages.deactivatePackage("refactor");
    }
  });
});
