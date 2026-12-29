const {
  CompositeDisposable,
  Disposable,
  Range,
  ServiceSelection,
  waitWithSignal,
} = require("lumine");
const ApplyEdits = require("./apply-edits");

const MAX_RENAME_LENGTH = 4096;

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function describeResponse({ editorFiles, bufferFiles }) {
  const total = editorFiles.length + bufferFiles.length;
  const lines = [`Rename succeeded. ${pluralize(total, "file")} affected.`];
  if (editorFiles.length > 0) {
    lines.push("", "Open files in workspace:", ...editorFiles);
  }
  if (bufferFiles.length > 0) {
    lines.push("", "Other files:", ...bufferFiles);
  }
  return lines.join("\n");
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "refactor",
      tips: [
        "You can rename the symbol under the cursor across the project with {{ 'refactor:rename' | keystroke }}",
      ],
    };
  },

  providers: [],

  activate() {
    this.activation = Symbol("refactor activation");
    this.mutations = new Set();
    this.unloadSignal = null;
    this.renameSequence = 0;
    this.renameRequests = new Map();
    this.windowSequences = new Map();
    this.dialogs = new Map();
    this.renameRequest = null;
    this.dialogRequest = null;
    this.offerUndoNotification = false;
    this.sorting = new ServiceSelection();
    this.subscriptions = new CompositeDisposable(
      this.sorting,
      lumine.commands.add("lumine-workspace", {
        "refactor:rename": {
          description: "Rename the symbol under the cursor everywhere it appears.",
          isAvailable: (event) => {
            const editor = this.commandEditor(event);
            return Boolean(
              !this.unloadSignal &&
              editor &&
              !editor.isReadOnly() &&
              editor.getCursorCount() === 1 &&
              this.providersForEditor(editor).length > 0,
            );
          },
          didDispatch: (event) => this.rename(event),
        },
        "refactor:list-providers": {
          description: "Report which packages can rename in this file.",
          didDispatch: () => this.listProviders(),
        },
      }),
      lumine.config.observe("refactor.offerUndoNotification", (value) => {
        this.offerUndoNotification = value;
      }),
    );
  },

  async deactivate() {
    this.activation = null;
    this.unloadSignal = null;
    for (const request of [...(this.renameRequests?.values() ?? [])]) this.retireRename(request);
    const dialogs = [...(this.dialogs?.values() ?? [])];
    this.dialogs?.clear();
    for (const record of dialogs) record.lease.dispose();
    this.dialog = null;
    this.subscriptions?.dispose();
    this.providers.length = 0;
    await Promise.all(dialogs.map(({ dialog }) => dialog.destroy()));
  },

  // Only local writes and their rollback own the window. A prompt or a
  // provider ignoring cancellation must never keep it open.
  async prepareToUnloadWindow(signal) {
    signal.throwIfAborted();
    this.unloadSignal = signal;
    signal.addEventListener(
      "abort",
      () => {
        if (this.unloadSignal !== signal) return;
        this.unloadSignal = null;
        lumine.commands.invalidateAvailability();
      },
      { once: true },
    );
    for (const request of this.renameRequests.values()) {
      if (!request.committing) this.retireRename(request);
    }
    lumine.commands.invalidateAvailability();
    const results = await waitWithSignal(Promise.all(this.mutations), signal);
    const failure = results.find(Boolean);
    if (failure) throw failure;
  },

  beginMutation() {
    const mutations = this.mutations;
    const { promise, resolve } = Promise.withResolvers();
    mutations.add(promise);
    return (error) => {
      mutations.delete(promise);
      resolve(error);
    };
  },

  consumeTreeViewSorting(service, delivery) {
    return this.sorting?.add(service, delivery) ?? new Disposable();
  },

  consumeRefactor(provider) {
    const activation = this.activation;
    this.providers.push(provider);
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      if (this.activation !== activation) return;
      const index = this.providers.indexOf(provider);
      if (index !== -1) this.providers.splice(index, 1);
      lumine.commands.invalidateAvailability();
      for (const request of this.renameRequests.values())
        if (
          request &&
          !this.providers.includes(provider) &&
          (request.provider === provider || this.providersForEditor(request.editor).length === 0)
        )
          this.retireRename(request);
    });
  },

  // Score for ranking providers: priority first, with a nudge so a provider
  // that supports `prepareRename` beats one that does not, all else equal.
  scoreProvider(provider) {
    return (provider.priority ?? 0) + (provider.prepareRename ? 0.001 : 0);
  },

  // Providers whose grammar scopes cover the editor's grammar, best first.
  // `grammarScopes` is a live getter on the provider, so it is re-read on
  // every invocation rather than snapshotted at consume time.
  providersForEditor(editor) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return [];
    const scope = editor.getGrammar()?.scopeName;
    if (!scope) return [];
    return this.providers
      .filter((provider) => Array.from(provider.grammarScopes ?? []).includes(scope))
      .sort((a, b) => this.scoreProvider(b) - this.scoreProvider(a));
  },

  listProviders() {
    const lines = this.providers.map((provider) => {
      const scopes = Array.from(provider.grammarScopes ?? []).map((scope) => `\`${scope}\``);
      const name = provider.packageName ?? "unknown package";
      return `* \`${name}\`: ${scopes.length > 0 ? scopes.join(", ") : "no grammar scopes"}`;
    });
    lumine.notifications.addInfo("Rename providers", {
      persistent: true,
      description:
        lines.length > 0
          ? `Found ${pluralize(lines.length, "provider")} offering rename support:\n\n${lines.join("\n")}`
          : "No rename providers are registered.",
    });
  },

  commandEditor(event) {
    const context = event?.context;
    return (
      lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false }) ??
      (context
        ? (context.embeddedEditor ??
          context.editor ??
          context.window?.getEditorContainer?.()?.getActiveEmbeddedTextEditor?.() ??
          null)
        : (lumine.workspace.getActiveEmbeddedTextEditor() ??
          lumine.workspace.getActiveTextEditor()))
    );
  },

  async rename(event) {
    const activation = this.activation;
    if (!activation || this.unloadSignal) return;
    const editor = this.commandEditor(event);
    if (!editor) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const mode = editor.getBuffer().getLanguageMode();
    if (editor.isReadOnly()) {
      lumine.notifications.addWarning("Rename requires a writable source editor.");
      return;
    }
    if (editor.hasMultipleCursors()) {
      event?.abortKeyBinding?.();
      lumine.notifications.addWarning("Rename requires a single cursor or selection.");
      return;
    }

    const providers = this.providersForEditor(editor);
    if (
      editor.getGrammar?.() === lumine.grammars.nullGrammar ||
      editor.getBuffer().getLanguageMode() !== mode
    )
      return;
    if (providers.length === 0) {
      lumine.notifications.addError("No provider", {
        description: "No provider is available to rename symbols in this kind of file.",
      });
      return;
    }

    // Start from the selection, or from the word under the cursor. A provider
    // that supports `prepareRename` may refine this range and may supply a
    // placeholder name; the first provider whose prepare call succeeds is the
    // one used for the rename itself.
    let range = editor.getSelectedBufferRange();
    if (range.isEmpty()) range = editor.getLastCursor().getCurrentWordBufferRange();
    const window =
      event?.context?.window ??
      lumine.workspace.getWindowForElement(editor.getElement()) ??
      lumine.workspace.getMainWindow();
    const sequence = ++this.renameSequence;
    this.windowSequences.set(window, sequence);
    this.retireRename(this.renameRequests.get(window));
    if (
      this.unloadSignal ||
      this.activation !== activation ||
      this.windowSequences.get(window) !== sequence
    )
      return;
    const request = {
      activation,
      editor,
      window,
      workspaceEditor: window.getEditorContainer().getActiveEmbeddedTextEditor(),
      buffer: editor.getBuffer(),
      path: editor.getPath(),
      grammar: editor.getGrammar(),
      mode,
      phase: "preparing",
      changed: false,
      confirmed: false,
      retired: false,
      controller: new AbortController(),
      subscriptions: new CompositeDisposable(),
    };
    this.renameRequests.set(window, request);
    this.renameRequest = request;
    const retire = () => this.retireRename(request);
    request.subscriptions.add(
      request.buffer.onDidChange(() => {
        request.changed = true;
        // A provider may own its edits and report outcome: applied. Keep that
        // outcome available, but never apply returned ranges to changed text.
        if (!["provider", "applying"].includes(request.phase)) retire();
      }),
      editor.onDidChangePath(retire),
      editor.onDidChangeGrammar(retire),
      editor.onDidChangeReadOnly(retire),
      editor.onDidDestroy(retire),
      editor.onDidChangeCursorBufferPosition(() => {
        if (request.phase === "preparing") retire();
      }),
      window.onWillDestroy(retire),
      window.getEditorContainer().onDidChangeActivePaneItem(() => {
        if (
          !request.confirmed &&
          ![editor, request.workspaceEditor].includes(
            window.getEditorContainer().getActiveEmbeddedTextEditor(),
          )
        )
          retire();
      }),
    );
    try {
      await this.performRename(request, providers, range);
    } catch (error) {
      if (this.isCurrentRename(request) && error?.name !== "AbortError") this.showError(error);
    } finally {
      this.retireRename(request);
    }
  },

  isCurrentRename(request) {
    if (
      request.retired ||
      (request.provider && !this.providersForEditor(request.editor).includes(request.provider))
    )
      return false;
    return (
      !request.retired &&
      this.activation === request.activation &&
      this.renameRequests.get(request.window) === request &&
      !request.editor.isDestroyed() &&
      !request.editor.isReadOnly() &&
      request.editor.getBuffer() === request.buffer &&
      request.editor.getPath() === request.path &&
      request.editor.getGrammar() === request.grammar &&
      request.editor.getGrammar() !== lumine.grammars.nullGrammar &&
      request.editor.getBuffer().getLanguageMode() === request.mode &&
      (!request.changed || ["provider", "applying"].includes(request.phase)) &&
      (request.confirmed ||
        [request.editor, request.workspaceEditor].includes(
          request.window.getEditorContainer().getActiveEmbeddedTextEditor(),
        ))
    );
  },

  retireRename(request) {
    if (!request || request.retired) return;
    request.retired = true;
    request.controller.abort();
    request.subscriptions.dispose();
    if (this.renameRequests.get(request.window) === request)
      this.renameRequests.delete(request.window);
    if (this.renameRequest === request) this.renameRequest = null;
    if (request.ownsDialog) {
      request.ownsDialog = false;
      this.dialogRequest = null;
      this.dialogs.get(request.window)?.dialog.cancel();
    }
  },

  waitForRename(request, pending) {
    return waitWithSignal(pending, request.controller.signal, () => undefined);
  },

  async performRename(request, providers, range) {
    const { editor } = request;
    const options = {
      signal: request.controller.signal,
      isCurrent: () =>
        this.isCurrentRename(request) && (!request.changed || request.phase === "applying"),
      beforeMutation: () => {
        request.phase = "applying";
      },
    };

    // A provider that prepares successfully is tried first, but the others
    // stay in the running: a provider declining the rename itself falls
    // through to the next one below.
    let ordered = providers;
    let placeholder = null;
    try {
      for (const candidate of providers) {
        if (!candidate.prepareRename) continue;
        if (!this.isCurrentRename(request)) return;
        if (!this.providersForEditor(editor).includes(candidate)) continue;
        if (!this.isCurrentRename(request)) return;
        request.provider = candidate;
        const prepared = await this.waitForRename(
          request,
          candidate.prepareRename(editor, range.start, options),
        );
        if (!this.isCurrentRename(request)) return;
        if (!prepared) continue;
        ordered = [candidate, ...providers.filter((other) => other !== candidate)];
        if (prepared.range) range = Range.fromObject(prepared.range);
        placeholder = prepared.placeholder ?? null;
        break;
      }
    } catch (error) {
      if (this.isCurrentRename(request) && !request.changed) this.showError(error);
      return;
    }

    // Pre-select the symbol so the user sees exactly what will be renamed.
    if (!this.isCurrentRename(request)) return;
    if (
      request.buffer.getTextLengthInRange(range) > MAX_RENAME_LENGTH ||
      (typeof placeholder === "string" && placeholder.length > MAX_RENAME_LENGTH)
    ) {
      this.showError(
        new Error(
          `Rename supports complete symbols and placeholders up to ${MAX_RENAME_LENGTH} UTF-16 code units.`,
        ),
      );
      return;
    }
    request.phase = "prompt";
    editor.setSelectedBufferRange(range);
    const originalText = placeholder == null ? editor.getTextInBufferRange(range) : null;

    this.dialogRequest = request;
    request.ownsDialog = true;
    const newName = await this.waitForRename(
      request,
      this.promptForName(placeholder ?? originalText, request.window),
    );
    request.ownsDialog = false;
    if (this.dialogRequest === request) this.dialogRequest = null;
    if (!this.isCurrentRename(request)) return;
    if (!newName) return;
    if (newName.length > MAX_RENAME_LENGTH) {
      this.showError(
        new Error(
          `Rename supports replacement names up to ${MAX_RENAME_LENGTH} UTF-16 code units.`,
        ),
      );
      return;
    }
    if (newName === (originalText ?? editor.getTextInBufferRange(range))) return;
    request.confirmed = true;
    request.phase = "provider";

    // A provider resolving to null cannot rename at this position, so the
    // next one gets a turn. Any other result belongs to the provider that
    // returned it and ends the search.
    let result = null;
    try {
      for (const candidate of ordered) {
        if (!this.isCurrentRename(request) || request.changed) return;
        if (!this.providersForEditor(editor).includes(candidate)) continue;
        if (!this.isCurrentRename(request)) return;
        request.provider = candidate;
        const pending = Promise.resolve(
          candidate.rename(editor, range.start, newName, options),
        ).then((response) => {
          // Take ownership as soon as the provider resolves. Cancellation can
          // settle the wait before its continuation receives the response.
          if (request.retired) response?.dispose?.();
          else result = response;
        });
        await this.waitForRename(request, pending);
        if (!this.isCurrentRename(request)) {
          result?.dispose?.();
          return;
        }
        if (result) break;
      }
    } catch (error) {
      if (this.isCurrentRename(request) && !request.changed) this.showError(error);
      return;
    }
    if (!result) return;
    try {
      await this.applyRenameResult(request, result, options);
    } finally {
      result.dispose?.();
    }
  },

  async applyRenameResult(request, result, options) {
    // The provider applied the edit itself — it needed file create, rename, or
    // delete operations that only it can perform — so there is nothing left to
    // apply here, and undo belongs to the provider too.
    if (result.outcome === "applied") {
      if (this.offerUndoNotification) {
        lumine.notifications.addSuccess("Rename succeeded", {
          persistent: true,
          description: `${pluralize(result.paths?.length ?? 0, "file")} affected.`,
        });
      }
      return;
    }
    // Applying was declined or failed on the provider's side; it has already
    // told the user why.
    if (result.outcome === "aborted") return;
    if (!result.edits?.size && !result.orderedEdits?.size) return;
    request.phase = "staging";
    if (!options.isCurrent() || result.isCurrent?.() === false) return;

    let renameResponse, finish, failure;
    try {
      renameResponse = await ApplyEdits.execute(result.edits, {
        orderedEdits: result.orderedEdits,
        sourceEditor: request.editor,
        window: request.window,
        isCurrent: () => options.isCurrent() && result.isCurrent?.() !== false,
        willApply: () => {
          if (this.unloadSignal || request.retired) return false;
          request.committing = true;
          finish = this.beginMutation();
          options.beforeMutation();
        },
      });
    } catch (error) {
      failure = error;
      if (this.isCurrentRename(request) && error?.name !== "AbortError") this.showError(error);
      return;
    } finally {
      finish?.(failure);
    }
    if (!this.isCurrentRename(request)) {
      renameResponse.dispose();
      return;
    }

    if (this.offerUndoNotification) {
      const activation = request.activation;
      const service = this.sorting.current;
      let description;
      try {
        description = await renameResponse.describe(service);
      } catch (error) {
        // Sorting is optional. A failed presentation must never lose Undo.
        console.error("Unable to sort renamed files", error);
        description = await renameResponse.describe();
      }
      if (!this.isCurrentRename(request)) {
        renameResponse.dispose();
        return;
      }
      const notification = lumine.notifications.addSuccess("Rename succeeded", {
        persistent: true,
        detail: describeResponse(description),
        buttons: [
          {
            text: "Undo",
            onDidClick: async () => {
              if (this.unloadSignal || this.activation !== activation) return;
              const finishUndo = this.beginMutation();
              let undoFailure;
              try {
                if (!(await renameResponse.revert()))
                  lumine.notifications.addWarning(
                    "Cannot undo the rename because its targets changed.",
                  );
              } catch (error) {
                undoFailure = error;
                this.showError(error, "Rename undo failed");
              } finally {
                finishUndo(undoFailure);
                notification.dismiss();
              }
            },
          },
        ],
      });
      // Once the notification is gone the response can release the buffers it
      // loaded for files that were not open in the workspace.
      notification.onDidDismiss(() => renameResponse.dispose());
    } else {
      renameResponse.dispose();
    }
  },

  promptForName(initialName, window = lumine.workspace.getMainWindow()) {
    let record = this.dialogs.get(window);
    if (!record) {
      const RenameDialog = require("./rename-dialog");
      const dialog = new RenameDialog(window);
      const lease = window.onWillDestroy(() => {
        this.dialogs.delete(window);
        lease.dispose();
        void dialog.destroy();
      });
      record = { dialog, lease };
      this.dialogs.set(window, record);
    }
    this.dialog = record.dialog;
    return record.dialog.show({ initialName });
  },

  showError(error, title = "Rename error") {
    lumine.notifications.addError(title, {
      persistent: true,
      detail: error?.message ?? String(error),
      stack: error?.stack,
    });
  },
};
