import {
  experimental_useRpcMutation as useRpcMutation,
  type ComposerMention,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import type { Editor } from "@tiptap/react";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  promptEditorInlineContentFromValue,
  promptEditorValueFromDoc,
} from "../editor/prompt-editor-serialization";
import { SCOTT_SECRETS_PLUGIN_ID, scottSecretsEphemeralContract } from "../../contract/secrets";
import {
  detectPastedSecrets,
  isValidSecretVariableName,
  suggestUniqueVariableName,
} from "../../core/secret-detect";
import {
  duplicateSecretNames,
  formatRawSecretsForPaste,
  formatStoredSecretReferences,
  removeStagedSecret,
  renameStagedSecret,
  resolveEphemeralTarget,
  stageDetectedSecrets,
  type StagedSecret,
} from "./state";

export const PENDING_SECRETS_SUBMIT_BLOCKED_REASON =
  "Secure or remove pending secrets before sending.";

export interface UseSecretPasteOptions {
  composer: PluginComposerApi;
  editorRef: { current: Editor | null };
  lastSyncedEditorValueRef: {
    current: { text: string; mentions: readonly ComposerMention[] } | null;
  };
  onChangeRef: { current: (text: string, mentions: readonly ComposerMention[]) => void };
}

export interface SecretPasteHandleOptions {
  /** True when the user pressed Cmd/Ctrl+Shift+V (raw paste bypasses interception). */
  skip: boolean;
  readCopiedMessage: (html: string) => { text: string; imageUrl: string } | null;
}

export interface SecretPasteController {
  readonly stagedSecrets: readonly StagedSecret[];
  readonly revealedIds: ReadonlySet<string>;
  readonly duplicateNames: ReadonlySet<string>;
  readonly hasPendingSecrets: boolean;
  readonly canSecure: boolean;
  readonly isSecuring: boolean;
  readonly confirmPasteRaw: boolean;
  readonly submitBlockedNotice: boolean;
  readonly secureError: string | null;
  handlePaste(event: ClipboardEvent, options: SecretPasteHandleOptions): boolean;
  toggleReveal(id: string): void;
  renameSecret(id: string, nextName: string, mode: "rename" | "replace"): void;
  suggestRenameFor(id: string): string;
  removeSecret(id: string): void;
  secureAll(): Promise<void>;
  secureOne(id: string): Promise<void>;
  requestPasteAsIs(): void;
  cancelPasteAsIs(): void;
  confirmPasteAsIs(): void;
  warnPendingSubmit(): void;
}

interface ScopedSecretState {
  readonly key: string;
  readonly stagedSecrets: readonly StagedSecret[];
  readonly revealedIds: ReadonlySet<string>;
  readonly confirmPasteRaw: boolean;
  readonly submitBlockedNotice: boolean;
  readonly secureError: string | null;
}

const EMPTY_SECRETS: readonly StagedSecret[] = [];
const EMPTY_REVEALED: ReadonlySet<string> = new Set();

function emptyScopedState(key: string): ScopedSecretState {
  return {
    key,
    stagedSecrets: EMPTY_SECRETS,
    revealedIds: EMPTY_REVEALED,
    confirmPasteRaw: false,
    submitBlockedNotice: false,
    secureError: null,
  };
}

function hasClipboardFiles(clipboardData: DataTransfer | null): boolean {
  return Array.from(clipboardData?.items ?? []).some((item) => item.kind === "file");
}

function sanitizeRpcError(error: unknown, secretValues: readonly string[]): string {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : "Could not store secrets securely. Ensure the Secrets plugin is enabled and the target host is connected.";
  if (secretValues.some((value) => value.length > 0 && message.includes(value))) {
    return "Could not store secrets securely on the target host.";
  }
  return message;
}

export function useSecretPaste({
  composer,
  editorRef,
  lastSyncedEditorValueRef,
  onChangeRef,
}: UseSecretPasteOptions): SecretPasteController {
  const composerKey = composer.key;
  // Staged secrets live strictly in local React state (never written into composer draft or localStorage).
  // Keying by `composerKey` discards staged secrets immediately when switching threads/drafts.
  const [scopedState, setScopedState] = useState<ScopedSecretState>(() =>
    emptyScopedState(composerKey),
  );
  const state = scopedState.key === composerKey ? scopedState : emptyScopedState(composerKey);

  const stagedRef = useRef(state.stagedSecrets);
  const composerRef = useRef(composer);
  useEffect(() => {
    stagedRef.current = state.stagedSecrets;
    composerRef.current = composer;
  }, [state.stagedSecrets, composer]);

  const storeMutation = useRpcMutation({
    contract: scottSecretsEphemeralContract,
    pluginId: SCOTT_SECRETS_PLUGIN_ID,
    method: "storeEphemeralSecrets",
  });

  const updateState = useCallback(
    (updater: (current: ScopedSecretState) => ScopedSecretState) => {
      setScopedState((previous) => {
        const base = previous.key === composerKey ? previous : emptyScopedState(composerKey);
        return updater(base);
      });
    },
    [composerKey],
  );

  const insertPlainText = useCallback(
    (text: string, { ensureLeadingNewline = false } = {}) => {
      if (text.length === 0) return;
      const currentEditor = editorRef.current;
      if (!currentEditor || currentEditor.isDestroyed) {
        const currentText = composerRef.current.draft.text;
        const separator =
          ensureLeadingNewline && currentText.length > 0 && !currentText.endsWith("\n") ? "\n" : "";
        onChangeRef.current(
          `${currentText}${separator}${text}`,
          composerRef.current.draft.mentions,
        );
        return;
      }

      const selection = currentEditor.state.selection;
      const before = currentEditor.state.doc.textBetween(0, selection.from, "\n", "\n");
      const prefix =
        ensureLeadingNewline && before.length > 0 && !before.endsWith("\n") ? "\n" : "";
      const contentText = `${prefix}${text}`;
      currentEditor
        .chain()
        .focus()
        .insertContent(promptEditorInlineContentFromValue({ text: contentText, mentions: [] }))
        .setMeta("uiEvent", "paste")
        .run();
      const nextValue = promptEditorValueFromDoc(currentEditor.state.doc);
      lastSyncedEditorValueRef.current = nextValue;
      onChangeRef.current(nextValue.text, nextValue.mentions);
    },
    [editorRef, lastSyncedEditorValueRef, onChangeRef],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent, options: SecretPasteHandleOptions): boolean => {
      if (options.skip) return false;
      const clipboardData = event.clipboardData ?? null;
      if (!clipboardData || hasClipboardFiles(clipboardData)) return false;

      const html = clipboardData.getData("text/html") ?? "";
      if (html.trim().length > 0 && options.readCopiedMessage(html) !== null) return false;

      const plainText = clipboardData.getData("text/plain") ?? "";
      if (plainText.length === 0) return false;

      const existingNames = new Set(stagedRef.current.map((secret) => secret.name));
      const detection = detectPastedSecrets(plainText, { existingNames });
      if (!detection.hasSecrets) return false;

      event.preventDefault();
      updateState((current) => ({
        ...current,
        stagedSecrets: stageDetectedSecrets(current.stagedSecrets, detection.secrets, nanoid),
        confirmPasteRaw: false,
        submitBlockedNotice: false,
        secureError: null,
      }));

      if (detection.remainingText.length > 0) {
        insertPlainText(detection.remainingText);
      }
      return true;
    },
    [insertPlainText, updateState],
  );

  const toggleReveal = useCallback(
    (id: string) => {
      updateState((current) => {
        const next = new Set(current.revealedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { ...current, revealedIds: next };
      });
    },
    [updateState],
  );

  const renameSecret = useCallback(
    (id: string, nextName: string, mode: "rename" | "replace") => {
      updateState((current) => ({
        ...current,
        stagedSecrets: renameStagedSecret(current.stagedSecrets, id, nextName, mode),
        secureError: null,
        submitBlockedNotice: false,
      }));
    },
    [updateState],
  );

  const suggestRenameFor = useCallback((id: string): string => {
    const current = stagedRef.current;
    const target = current.find((secret) => secret.id === id);
    if (!target) return "SECRET_KEY";
    const otherNames = new Set(
      current.filter((secret) => secret.id !== id).map((secret) => secret.name),
    );
    return suggestUniqueVariableName(target.name, otherNames);
  }, []);

  const removeSecret = useCallback(
    (id: string) => {
      updateState((current) => {
        const nextSecrets = removeStagedSecret(current.stagedSecrets, id);
        if (nextSecrets.length === 0) return emptyScopedState(current.key);
        const nextRevealed = new Set(current.revealedIds);
        nextRevealed.delete(id);
        return {
          ...current,
          stagedSecrets: nextSecrets,
          revealedIds: nextRevealed,
        };
      });
    },
    [updateState],
  );

  const duplicateNames = useMemo(
    () => duplicateSecretNames(state.stagedSecrets),
    [state.stagedSecrets],
  );
  const allNamesValid = useMemo(
    () => state.stagedSecrets.every((secret) => isValidSecretVariableName(secret.name)),
    [state.stagedSecrets],
  );
  const canSecure =
    state.stagedSecrets.length > 0 &&
    duplicateNames.size === 0 &&
    allNamesValid &&
    !storeMutation.isPending;

  const secureSubset = useCallback(
    async (items: readonly StagedSecret[]) => {
      if (items.length === 0 || storeMutation.isPending) return;
      const names = items.map((item) => item.name);
      if (
        names.some((name) => !isValidSecretVariableName(name)) ||
        new Set(names).size !== names.length
      ) {
        updateState((current) => ({
          ...current,
          secureError: "Fix invalid or duplicate variable names before securing.",
        }));
        return;
      }

      updateState((current) => ({ ...current, secureError: null, confirmPasteRaw: false }));
      const target = resolveEphemeralTarget(composerRef.current);
      try {
        const result = await storeMutation.mutate({
          ...target,
          secrets: items.map((item) => ({ name: item.name, value: item.value })),
        });
        const refsText = formatStoredSecretReferences(result.stored);
        insertPlainText(refsText, { ensureLeadingNewline: true });

        const securedIds = new Set(items.map((item) => item.id));
        updateState((current) => {
          const remaining = current.stagedSecrets.filter((item) => !securedIds.has(item.id));
          if (remaining.length === 0) return emptyScopedState(current.key);
          const nextRevealed = new Set(current.revealedIds);
          for (const id of securedIds) nextRevealed.delete(id);
          return {
            ...current,
            stagedSecrets: remaining,
            revealedIds: nextRevealed,
            submitBlockedNotice: false,
          };
        });
      } catch (error) {
        const message = sanitizeRpcError(
          error,
          items.map((item) => item.value),
        );
        updateState((current) => ({ ...current, secureError: message }));
      }
    },
    [insertPlainText, storeMutation, updateState],
  );

  const secureAll = useCallback(async () => {
    await secureSubset(stagedRef.current);
  }, [secureSubset]);

  const secureOne = useCallback(
    async (id: string) => {
      const target = stagedRef.current.find((item) => item.id === id);
      if (!target) return;
      await secureSubset([target]);
    },
    [secureSubset],
  );

  const requestPasteAsIs = useCallback(() => {
    updateState((current) => ({ ...current, confirmPasteRaw: true, secureError: null }));
  }, [updateState]);

  const cancelPasteAsIs = useCallback(() => {
    updateState((current) => ({ ...current, confirmPasteRaw: false }));
  }, [updateState]);

  const confirmPasteAsIs = useCallback(() => {
    const items = stagedRef.current;
    if (items.length === 0) return;
    const raw = formatRawSecretsForPaste(items);
    updateState((current) => emptyScopedState(current.key));
    insertPlainText(raw, { ensureLeadingNewline: true });
  }, [insertPlainText, updateState]);

  const warnPendingSubmit = useCallback(() => {
    updateState((current) => ({ ...current, submitBlockedNotice: true }));
  }, [updateState]);

  return {
    stagedSecrets: state.stagedSecrets,
    revealedIds: state.revealedIds,
    duplicateNames,
    hasPendingSecrets: state.stagedSecrets.length > 0,
    canSecure,
    isSecuring: storeMutation.isPending,
    confirmPasteRaw: state.confirmPasteRaw,
    submitBlockedNotice: state.submitBlockedNotice,
    secureError: state.secureError,
    handlePaste,
    toggleReveal,
    renameSecret,
    suggestRenameFor,
    removeSecret,
    secureAll,
    secureOne,
    requestPasteAsIs,
    cancelPasteAsIs,
    confirmPasteAsIs,
    warnPendingSubmit,
  };
}
