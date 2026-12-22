import { useTemplateChange } from "../prompt-stash/useTemplateChange";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  experimental_useActiveComposer as useActiveComposer,
  experimental_useProviders as useProviders,
  useBbNavigate,
  useComposers,
  useSdk,
  type BbNavigate,
  type ComposerSelection,
  type PluginBrowserBbSdk,
  type PluginComposerApi,
  type PluginProvidersState,
} from "@get-bb/plugin-sdk/app";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { isDraftEmpty } from "../composer-draft";
import { applySelection } from "../composer-settings/apply-selection";
import { currentPlaces } from "../machine-picker/machine-data";
import { stashComposerDraft } from "../prompt-stash/events";
import { isSideChatComposer } from "../side-chat-composer";
import type { PromptLinkNotice, PromptLinkSeed } from "./events";
import {
  formatPromptWithPr,
  matchProjectByRepo,
  type ParsedPromptLink,
  type ProjectMatchCandidate,
} from "./url";

export interface PromptLinkDialogProps {
  incoming: ParsedPromptLink | null;
  notice: PromptLinkNotice | null;
  onIncomingHandled: () => void;
  onNoticeDismiss: () => void;
  onNoticeShow: (notice: PromptLinkNotice) => void;
}

interface ResolvedPromptLink {
  link: ParsedPromptLink;
  finalPrompt: string;
  targetComposer: PluginComposerApi | null;
  targetKind: "thread" | "new-thread";
  matchedProjectId: string | null;
  matchedProjectName: string | null;
  providerId: string | undefined;
  model: string | undefined;
  warnings: string[];
  notices: string[];
}

function buildSafetyMessages(
  link: ParsedPromptLink,
  warnings: readonly string[],
  notices: readonly string[],
): PromptLinkNotice | null {
  const all = [...warnings, ...notices];
  if (all.length === 0) return null;
  if (link.strippedCount > 0) {
    return {
      id: `link-warn-${Date.now()}`,
      variant: "warning",
      title: "Hidden characters removed from prompt link",
      messages: all,
    };
  }
  return {
    id: `link-info-${Date.now()}`,
    variant: warnings.length > 0 ? "warning" : "default",
    title: "Prompt link applied with adjustments",
    messages: all,
  };
}

function isRootComposeVisible(): boolean {
  const page = document.getElementById("root-compose-main-panel");
  const editor = page?.querySelector<HTMLElement>('[data-promptbox] [contenteditable="true"]');
  return Boolean(
    editor &&
    !editor.closest('[inert],[hidden],[aria-hidden="true"]') &&
    editor.checkVisibility?.() !== false,
  );
}

async function resolveProjectMatch(
  sdk: PluginBrowserBbSdk,
  repo: string | null,
): Promise<{ projectId: string | null; projectName: string | null; notice: string | null }> {
  if (!repo) return { projectId: null, projectName: null, notice: null };
  let projects: readonly ProjectMatchCandidate[] = currentPlaces().projects ?? [];
  if (projects.length === 0) {
    try {
      projects = await sdk.projects.list({ signal: AbortSignal.timeout(5_000) });
    } catch {
      projects = [];
    }
  }
  const matched = matchProjectByRepo(projects, repo);
  if (matched) return { projectId: matched.id, projectName: matched.name, notice: null };
  return {
    projectId: null,
    projectName: null,
    notice: `Repository "${repo}" was not found in BB — using your default project.`,
  };
}

function resolveProviderSelection(
  providersState: PluginProvidersState,
  requestedProvider: string | null,
  requestedModel: string | null,
): { providerId: string | undefined; model: string | undefined; notice: string | null } {
  let providerId = requestedProvider ?? undefined;
  let model = requestedModel ?? undefined;
  if (!providerId || providersState.status !== "ready") {
    return { providerId, model, notice: null };
  }
  const match = providersState.providers.find(
    (candidate) => candidate.id.toLowerCase() === providerId!.toLowerCase() && candidate.available,
  );
  if (match) return { providerId: match.id, model, notice: null };
  return {
    providerId: undefined,
    model: undefined,
    notice: `Provider "${providerId}" is not configured — falling back to your default provider.`,
  };
}

function isNewThreadComposer(composer: PluginComposerApi): boolean {
  return composer.scope.kind === "new-thread" && !isSideChatComposer(composer);
}

function findTargetComposer(
  incoming: ParsedPromptLink,
  composers: readonly PluginComposerApi[],
  activeComposer: PluginComposerApi | null,
): { targetKind: "thread" | "new-thread"; targetComposer: PluginComposerApi | null } {
  if (incoming.targetThreadId) {
    const match =
      composers.find(
        (candidate) =>
          candidate.scope.kind === "thread" && candidate.scope.threadId === incoming.targetThreadId,
      ) ??
      (activeComposer?.scope.kind === "thread" &&
      activeComposer.scope.threadId === incoming.targetThreadId
        ? activeComposer
        : null);
    if (match) return { targetKind: "thread", targetComposer: match };
  }
  const newThread =
    composers.find(isNewThreadComposer) ??
    (activeComposer && isNewThreadComposer(activeComposer) ? activeComposer : null);
  return { targetKind: "new-thread", targetComposer: newThread };
}

async function applyToThreadComposer(
  resolved: ResolvedPromptLink,
  onReconciled: (applied: ComposerSelection | null, error: string | null) => void,
): Promise<void> {
  const { targetComposer, finalPrompt, providerId, model } = resolved;
  if (!targetComposer) return;
  // Security invariant: never auto-send, never alter/escalate permissionMode.
  targetComposer.replace({ text: finalPrompt, mentions: [] });
  targetComposer.focus();
  const sameProvider = !providerId || targetComposer.selection?.providerId === providerId;
  if (model && sameProvider && targetComposer.selection?.model !== model) {
    const { applied, error } = await applySelection(targetComposer, { model });
    onReconciled(applied, error);
  }
}

async function applyToNewThreadComposer(
  resolved: ResolvedPromptLink,
  navigate: BbNavigate,
  onReconciled: (applied: ComposerSelection | null, error: string | null) => void,
): Promise<void> {
  const { finalPrompt, targetComposer, matchedProjectId, providerId, model } = resolved;
  const openPageCompose = () =>
    navigate.toCompose({
      projectId: matchedProjectId ?? undefined,
      initialPrompt: finalPrompt,
      experimental_replacePrompt: true,
      focusPrompt: true,
    });

  if (getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY)) {
    openPageCompose();
    return;
  }

  if (isRootComposeVisible() && targetComposer?.scope.kind === "new-thread") {
    targetComposer.replace({ text: finalPrompt, mentions: [] });
    const selection: ComposerSelection = {
      ...(matchedProjectId ? { projectId: matchedProjectId } : {}),
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
    };
    if (Object.keys(selection).length > 0) {
      const { applied, error } = await applySelection(targetComposer, selection);
      onReconciled(applied, error);
    }
    targetComposer.focus();
    return;
  }

  const promptLinkSeed: PromptLinkSeed = {
    text: finalPrompt,
    providerId,
    model,
    onApplied: onReconciled,
  };
  const unhandled = window.dispatchEvent(
    new CustomEvent("t3-composer:new-thread", {
      cancelable: true,
      detail: { projectId: matchedProjectId, source: "command", promptLink: promptLinkSeed },
    }),
  );
  if (unhandled) openPageCompose();
}

function ConfirmOverwriteDialog({
  pending,
  onCancel,
  onConfirm,
}: {
  pending: ResolvedPromptLink;
  onCancel: () => void;
  onConfirm: (stashCurrentFirst: boolean) => void;
}) {
  const hiddenCount = pending.link.strippedCount;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent data-t3-prompt-link-confirm="" className="max-w-md gap-3 p-4">
        <DialogHeader className="gap-1 pr-7">
          <DialogTitle className="truncate text-sm font-medium">Replace current draft?</DialogTitle>
          <DialogDescription className="text-xs">
            This composer already has an unsent draft. Choose whether to save it as a template first
            or replace it with the prompt link.
          </DialogDescription>
        </DialogHeader>

        {hiddenCount > 0 ? (
          <Alert variant="warning" data-t3-prompt-link-hidden-warning="" className="px-3 py-2">
            <Icon name="AlertTriangle" className="size-4" aria-hidden />
            <AlertTitle className="text-xs">Hidden characters removed from prompt link</AlertTitle>
            <AlertDescription className="text-xs">
              {hiddenCount} invisible Unicode{" "}
              {hiddenCount === 1 ? "character was" : "characters were"} stripped for safety. Review
              the prompt carefully before sending.
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-3">
          <p className="line-clamp-4 break-words text-xs text-foreground">
            {pending.finalPrompt || "(Empty prompt)"}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {pending.matchedProjectName ? (
              <Badge variant="secondary" size="sm">
                {pending.matchedProjectName}
              </Badge>
            ) : null}
            {pending.providerId ? (
              <Badge variant="outline" size="sm">
                {pending.providerId}
              </Badge>
            ) : null}
            {pending.model ? (
              <Badge variant="outline" size="sm">
                {pending.model}
              </Badge>
            ) : null}
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onCancel}
            className="max-md:min-h-11 pointer-coarse:min-h-11"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-t3-prompt-link-stash-replace=""
            onClick={() => onConfirm(true)}
            className="max-md:min-h-11 pointer-coarse:min-h-11"
          >
            Save template &amp; replace
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-t3-prompt-link-replace=""
            onClick={() => onConfirm(false)}
            className="max-md:min-h-11 pointer-coarse:min-h-11"
          >
            Replace draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PromptLinkBanner({
  notice,
  onDismiss,
}: {
  notice: PromptLinkNotice;
  onDismiss: () => void;
}) {
  const scopeProps = usePortalScopeProps();
  if (typeof document === "undefined") return null;
  const iconName =
    notice.variant === "warning"
      ? "AlertTriangle"
      : notice.variant === "success"
        ? "Check"
        : "Copy";

  return createPortal(
    <div
      {...scopeProps}
      data-t3-prompt-link-banner=""
      data-variant={notice.variant}
      className="pointer-events-none fixed left-1/2 top-4 z-50 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2"
    >
      <Alert variant={notice.variant} className="pointer-events-auto shadow-lg">
        <Icon name={iconName} className="size-4" aria-hidden />
        <AlertTitle className="pr-8 text-xs">{notice.title}</AlertTitle>
        {notice.messages.length > 0 ? (
          <AlertDescription className="text-xs">{notice.messages.join(" ")}</AlertDescription>
        ) : null}
        <AlertAction className="top-1.5 right-1.5">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Dismiss notice"
            data-t3-prompt-link-dismiss=""
            onClick={onDismiss}
            className="size-7 max-md:size-11 pointer-coarse:size-11"
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </Button>
        </AlertAction>
      </Alert>
    </div>,
    document.body,
  );
}

export default function PromptLinkDialog({
  incoming,
  notice,
  onIncomingHandled,
  onNoticeDismiss,
  onNoticeShow,
}: PromptLinkDialogProps) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const activeComposer = useActiveComposer();
  const composers = useComposers();
  const providersState = useProviders();

  const [pendingConfirm, setPendingConfirm] = useState<ResolvedPromptLink | null>(null);
  const lastHandledRef = useRef<ParsedPromptLink | null>(null);

  const reportReconciledSelection = useCallback(
    (resolved: ResolvedPromptLink, applied: ComposerSelection | null, error: string | null) => {
      const extraNotices: string[] = [];
      if (
        resolved.providerId &&
        applied?.providerId &&
        applied.providerId !== resolved.providerId
      ) {
        extraNotices.push(
          `Provider "${resolved.providerId}" was unavailable — using "${applied.providerId}".`,
        );
      } else if (resolved.model && applied?.model && applied.model !== resolved.model) {
        extraNotices.push(
          `Model "${resolved.model}" is not available — fell back to "${applied.model}".`,
        );
      } else if (error) {
        extraNotices.push(error);
      }
      if (extraNotices.length === 0) return;
      const merged = buildSafetyMessages(resolved.link, resolved.warnings, [
        ...resolved.notices,
        ...extraNotices,
      ]);
      if (merged) onNoticeShow(merged);
    },
    [onNoticeShow],
  );

  const { mutate } = useTemplateChange();
  const applyResolvedLink = useCallback(
    async (resolved: ResolvedPromptLink, stashCurrentFirst: boolean) => {
      const initialBanner = buildSafetyMessages(resolved.link, resolved.warnings, resolved.notices);
      if (initialBanner) onNoticeShow(initialBanner);

      if (
        stashCurrentFirst &&
        resolved.targetComposer &&
        !isDraftEmpty(resolved.targetComposer.draft)
      ) {
        if (!(await stashComposerDraft({ composer: resolved.targetComposer, mutate }))) return;
      }

      const onReconciled = (applied: ComposerSelection | null, error: string | null) =>
        reportReconciledSelection(resolved, applied, error);

      if (resolved.targetKind === "thread") {
        await applyToThreadComposer(resolved, onReconciled);
        return;
      }
      await applyToNewThreadComposer(resolved, navigate, onReconciled);
    },
    [navigate, onNoticeShow, reportReconciledSelection, mutate],
  );

  useEffect(() => {
    if (!incoming || incoming === lastHandledRef.current) return;
    lastHandledRef.current = incoming;
    let cancelled = false;

    const resolveAndHandle = async () => {
      const warnings: string[] = [];
      const notices: string[] = [];
      if (incoming.strippedCount > 0) {
        const noun = incoming.strippedCount === 1 ? "character" : "characters";
        warnings.push(
          `Removed ${incoming.strippedCount} hidden Unicode ${noun} from this prompt link.`,
        );
      }
      if (incoming.truncated) {
        notices.push("Prompt exceeded 8,000 characters and was truncated.");
      }

      const projectMatch = await resolveProjectMatch(sdk, incoming.repo);
      if (cancelled) return;
      if (projectMatch.notice) notices.push(projectMatch.notice);

      const providerMatch = resolveProviderSelection(
        providersState,
        incoming.provider,
        incoming.model,
      );
      if (providerMatch.notice) notices.push(providerMatch.notice);

      const { targetKind, targetComposer } = findTargetComposer(
        incoming,
        composers,
        activeComposer,
      );

      const resolved: ResolvedPromptLink = {
        link: incoming,
        finalPrompt: formatPromptWithPr(incoming.prompt, incoming.pr),
        targetComposer,
        targetKind,
        matchedProjectId: projectMatch.projectId,
        matchedProjectName: projectMatch.projectName,
        providerId: providerMatch.providerId,
        model: providerMatch.model,
        warnings,
        notices,
      };

      onIncomingHandled();

      if (targetComposer && !isDraftEmpty(targetComposer.draft)) {
        setPendingConfirm(resolved);
        return;
      }
      await applyResolvedLink(resolved, false);
    };

    void resolveAndHandle();
    return () => {
      cancelled = true;
    };
  }, [
    activeComposer,
    applyResolvedLink,
    composers,
    incoming,
    onIncomingHandled,
    providersState,
    sdk,
  ]);

  useEffect(() => {
    if (!notice?.autoDismissMs) return;
    const timer = window.setTimeout(onNoticeDismiss, notice.autoDismissMs);
    return () => window.clearTimeout(timer);
  }, [notice, onNoticeDismiss]);

  const confirmAndApply = useCallback(
    (stashCurrentFirst: boolean) => {
      if (!pendingConfirm) return;
      const resolved = pendingConfirm;
      setPendingConfirm(null);
      void applyResolvedLink(resolved, stashCurrentFirst);
    },
    [applyResolvedLink, pendingConfirm],
  );

  return (
    <>
      {pendingConfirm ? (
        <ConfirmOverwriteDialog
          pending={pendingConfirm}
          onCancel={() => setPendingConfirm(null)}
          onConfirm={confirmAndApply}
        />
      ) : null}
      {notice ? <PromptLinkBanner notice={notice} onDismiss={onNoticeDismiss} /> : null}
    </>
  );
}
