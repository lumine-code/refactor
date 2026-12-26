const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Refactor provider selection ownership", () => {
  let editor, main, edge, grammar;
  beforeEach(async (t) => {
    const pkg = await lumine.packages.activatePackage("language-text");
    await pkg.resourceLoadPromise;
    editor = await lumine.workspace.open();
    editor.setText("symbol");
    grammar = editor.getGrammar();
    main = (await lumine.packages.activatePackage("refactor")).mainModule;
    t.mock.method(main, "promptForName", async () => "replacement");
  });
  afterEach(() => {
    edge?.dispose();
    editor.destroy();
  });

  for (const phase of ["selection", "preparation"]) {
    for (const restore of [false, true]) {
      it(`does not read source or prompt after ${phase} selects None${restore ? " then restores the grammar" : ""}`, async (t) => {
        let changed = false,
          armed = false;
        const provider = {
          get grammarScopes() {
            if (armed && !changed && (phase === "selection" || main.renameRequest)) {
              changed = true;
              editor.setGrammar(lumine.grammars.nullGrammar);
              if (restore) editor.setGrammar(grammar);
            }
            return [grammar.scopeName];
          },
          prepareRename: t.mock.fn(async () => null),
          rename: t.mock.fn(async () => null),
        };
        edge = main.consumeRefactor(provider);
        armed = true;
        const read = t.mock.method(editor, "getTextInBufferRange");
        await main.rename();
        assert.equal(read.mock.callCount(), 0);
        assert.equal(main.promptForName.mock.callCount(), 0);
        assert.equal(provider.rename.mock.callCount(), 0);
        assert.equal(provider.prepareRename.mock.callCount(), 0);
        editor.setGrammar(grammar);
        await main.rename();
        assert.equal(main.promptForName.mock.callCount(), 1);
        assert.equal(provider.rename.mock.callCount(), 1);
        assert.equal(provider.prepareRename.mock.callCount(), 1);
      });
    }
  }
});
