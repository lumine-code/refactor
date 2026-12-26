const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the pulsar-refactor -> refactor rebrand and modernization. The
// command prefix, config namespace, and package name all move to `refactor`;
// the hand-rolled dialog and the dedent dependency are gone.
describe("refactor package assets", () => {
  it("ships the keymap as JSON under the refactor name", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("menus/main.json"), true);
    assert.ok(JSON.parse(read("package.json")).files.includes("menus"));
    assert.equal(exists("keymaps/pulsar-refactor.json"), false);
    assert.equal(exists("menus/pulsar-refactor.json"), false);

    const keymap = JSON.parse(read("keymaps/main.json"));
    assert.equal(keymap["lumine-text-editor:not([mini])"]["f2"], "refactor:rename");
  });

  it("is named `refactor` and points at lumine-code", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "refactor");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/refactor");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/refactor/issues");
    assert.equal(pkg.description, "Rename symbols across the project via provider-backed edits.");
    assert.equal(read("README.md").split(/\r?\n/)[2], pkg.description);
  });

  it("consumes the refactor.provider service at ^1.0.0", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.consumedServices["refactor.provider"].versions["^1.0.0"], "consumeRefactor");
    // The bare name was the hub's own package name, which said nothing about
    // what crosses the boundary.
    assert.equal(pkg.consumedServices["refactor"], undefined);
  });

  it("keeps its settings in the refactor namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.equal(schema.saveAfterEditInOpenBuffers.type, "boolean");
    assert.equal(schema.saveAfterEditInOpenBuffers.default, false);
    assert.equal(schema.offerUndoNotification.type, "boolean");
    assert.equal(schema.offerUndoNotification.default, false);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
    }
  });

  it("replaces the hand-rolled dialog with the editor's input dialog and drops dedent", () => {
    const pkg = JSON.parse(read("package.json"));
    // The dialog comes from lumine.workspace.addInputDialog, so the package
    // declares no dependency for it at all.
    assert.equal(pkg.dependencies, undefined);
    assert.equal(exists("lib/dialog.js"), false);
    assert.equal(exists("lib/element-builder.js"), false);
    assert.ok(read("lib/rename-dialog.js").includes("lumine.workspace.addInputDialog"));
  });

  it("has no leftover upstream branding in lib, keymaps, or README", () => {
    const files = ["README.md", "keymaps/main.json"];
    for (const file of fs.readdirSync(path.join(root, "lib"))) {
      files.push(`lib/${file}`);
    }
    for (const file of files) {
      const source = read(file);
      assert.ok(!source.includes("pulsar-refactor"));
      assert.doesNotMatch(source, /Pulsar/);
      assert.doesNotMatch(source, /\bAtom\b/);
      assert.ok(!source.includes("dedent"));
    }
  });
});
