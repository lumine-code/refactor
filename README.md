# refactor

Rename symbols across the project via provider-backed edits.

Place the cursor on a symbol and run the rename command. A provider (typically a language-server backend) computes every location that refers to the symbol, and the package applies the edits like a project-wide find-and-replace — transactionally, with one undo step per buffer.

The rename dialog accepts complete symbols, placeholders and replacement names up to 4096 UTF-16 code units. An oversized prepared range is rejected before extracting or selecting its text; other edits supplied by a provider are independent of this dialog-input limit.

## Features

- **Project-wide rename**: renames every reference the provider reports, across all affected files.
- **Prepared ranges**: providers that support prepare-rename pre-select the exact symbol range and can prefill the dialog with a placeholder name.
- **Transactional edits**: each buffer is edited under a checkpoint; a failure in any file reverts all of them.
- **Unopened files**: files not open in the workspace are loaded, edited, and saved automatically; open buffers are saved only when the save setting allows it.
- **Undo notification**: optional success notification listing the affected files with an Undo button.

![Rename a symbol through the TypeScript language server.](.github/demo.png)

## Installation

To install `refactor` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/refactor`.

## Commands

Commands available in `lumine-workspace`:

Rename acts on the editor that invoked the command, including an inactive split editor. A direct invocation without an editor target falls back to the active editor.

- `refactor:rename`: rename the symbol under the cursor across the project,
- `refactor:list-providers`: list the registered rename providers and their grammar scopes.

## Services

- `tree-view.sorting`: consumed to order each group of affected files in the rename notification.
- [`refactor.provider`](docs/refactor.provider.md): consumed to request rename edits from providers such as IDE backend packages.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
