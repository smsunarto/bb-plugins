import { useTemplateChange } from "../prompt-stash/useTemplateChange";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { isDraftEmpty } from "../composer-draft";
import { applySelection } from "../composer-settings/apply-selection";
import { currentPlaces } from "../machine-picker/machine-data";
import { stashComposerDraft } from "../prompt-stash/events";
import { isSideChatComposer } from "../side-chat-composer";
import {
  PROMPT_LINK_EVENT,
  emitIncomingPromptLink,
  takePromptLinkNotice,
  takePromptLinks,
  type PromptLinkNotice,
  type PromptLinkSeed,
} from "./events";
import {
  formatPromptWithPr,
  matchProjectByRepo,
  type ParsedPromptLink,
  type ProjectMatchCandidate,
} from "./url";

/** How long a slow read or a page that is still opening may hold a link up. */
const WAIT_LIMIT_MS = 8_000;
/** A link that opens sooner says nothing about waiting. */
const WAIT_NOTICE_DELAY_MS = 300;

/** One link opens at a time. The others wait behind it until it is handled. */
function useIncomingLinks() {
  const [links, setLinks] = useState<readonly ParsedPromptLink[]>([]);
  const [notice, setNotice] = useState<PromptLinkNotice | null>(null);
  useEffect(() => {
    const receive = () => {
      const received = takePromptLinks();
      if (received.length > 0) setLinks((current) => [...current, ...received]);
      const nextNotice = takePromptLinkNotice();
      if (nextNotice) setNotice(nextNotice);
    };
    window.addEventListener(PROMPT_LINK_EVENT, receive);
    receive();
    return () => window.removeEventListener(PROMPT_LINK_EVENT, receive);
  }, []);
  return {
    incoming: links[0] ?? null,
    finishIncoming: () => setLinks((current) => current.slice(1)),
    notice,
    setNotice,
  };
}

interface ResolvedPromptLink {
  link: ParsedPromptLink;
  finalPrompt: string;
  targetComposer: PluginComposerApi | null;
  /** Whether the link fills that composer itself. Otherwise the popup opens on it. */
  fillsComposer: boolean;
  matchedProjectId: string | null;
  matchedProjectName: string | null;
  providerId: string | undefined;
  model: string | undefined;
  warnings: string[];
  notices: string[];
}

/** A link that could not be opened, kept for its text and for another try. */
interface FailedPromptLink {
  link: ParsedPromptLink;
  title: string;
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

type ProjectMatch = { projectId: string | null; projectName: string | null; notice: string | null };

/** The project a link names, or null when the projects could not be read. */
async function resolveProjectMatch(
  sdk: PluginBrowserBbSdk,
  repo: string | null,
): Promise<ProjectMatch | null> {
  if (!repo) return { projectId: null, projectName: null, notice: null };
  const list = () => sdk.projects.list({ signal: AbortSignal.timeout(WAIT_LIMIT_MS / 2) });
  const projects: readonly ProjectMatchCandidate[] | null =
    currentPlaces().projects ??
    (await list()
      .catch(list)
      .catch(() => null));
  if (!projects) return null;
  const matched = matchProjectByRepo(projects, repo);
  if (matched) return { projectId: matched.id, projectName: matched.name, notice: null };
  return {
    projectId: null,
    projectName: null,
    notice: `Repository "${repo}" was not found in BB — using your default project.`,
  };
}

/** What `find` returns once it finds something, or null after the limit. */
async function waitFor<T>(find: () => T | null | undefined, signal: AbortSignal) {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const found = find();
    if (found || signal.aborted || Date.now() >= deadline) return found ?? null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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

function isThreadComposer(threadId: string) {
  return ({ scope }: PluginComposerApi) => scope.kind === "thread" && scope.threadId === threadId;
}

type Reconciled = (applied: ComposerSelection | null, error: string | null) => void;

// Security invariant: never auto-send, never alter/escalate permissionMode.
async function fillComposer(
  composer: PluginComposerApi,
  { link, finalPrompt, matchedProjectId, providerId, model }: ResolvedPromptLink,
  onReconciled: Reconciled,
): Promise<void> {
  composer.replace({ text: finalPrompt, mentions: [] });
  composer.focus();
  const selection: ComposerSelection = {};
  if (!link.targetThreadId) {
    if (matchedProjectId) selection.projectId = matchedProjectId;
    if (providerId) selection.providerId = providerId;
    if (model) selection.model = model;
  } else if (
    model &&
    composer.selection?.model !== model &&
    (!providerId || composer.selection?.providerId === providerId)
  ) {
    selection.model = model;
  }
  if (Object.keys(selection).length === 0) return;
  const { applied, error } = await applySelection(composer, selection);
  onReconciled(applied, error);
}

/** Opens the popup on the link. False when nothing takes it. */
function openInPopup(
  { finalPrompt, matchedProjectId, providerId, model }: ResolvedPromptLink,
  onReconciled: Reconciled,
  onFailed: () => void,
): boolean {
  const promptLink: PromptLinkSeed = {
    text: finalPrompt,
    providerId,
    model,
    onApplied: onReconciled,
    onFailed,
  };
  return !window.dispatchEvent(
    new CustomEvent("t3-composer:new-thread", {
      cancelable: true,
      detail: { projectId: matchedProjectId, source: "command", promptLink },
    }),
  );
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
  variant,
  icon,
  title,
  children,
  dismissLabel,
  onDismiss,
}: {
  variant: PromptLinkNotice["variant"];
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  dismissLabel: string;
  onDismiss: () => void;
}) {
  return (
    // The tones are translucent, so the page would show through without a solid backing.
    <div className="rounded-lg bg-popover">
      <Alert
        variant={variant}
        data-t3-prompt-link-banner=""
        data-variant={variant}
        className="pointer-events-auto shadow-lg"
      >
        {icon}
        <AlertTitle className="truncate pr-8 text-xs" title={title}>
          {title}
        </AlertTitle>
        {children}
        <AlertAction className="top-1.5 right-1.5">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={dismissLabel}
            data-t3-prompt-link-dismiss=""
            onClick={onDismiss}
            className="size-7 max-md:size-11 pointer-coarse:size-11"
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}

const NOTICE_ICONS = { warning: "AlertTriangle", success: "Check", default: "Copy" } as const;

/** What the link flow reads from BB, as it stands when asked. */
interface Surroundings {
  sdk: PluginBrowserBbSdk;
  navigate: BbNavigate;
  composers: readonly PluginComposerApi[];
  activeComposer: PluginComposerApi | null;
  providersState: PluginProvidersState;
}

interface Target {
  composer: PluginComposerApi | null;
  /** Whether the link fills that composer itself, so it cannot open without one. */
  fills: boolean;
  /** Why the link cannot open while that composer is missing. */
  error?: string;
}

/** The composer a link is for, once it is there. */
async function findTarget(
  link: ParsedPromptLink,
  now: () => Surroundings,
  signal: AbortSignal,
): Promise<Target> {
  const find = (matches: (composer: PluginComposerApi) => boolean) => {
    const { composers, activeComposer } = now();
    return [...composers, activeComposer].find((composer) => composer && matches(composer)) ?? null;
  };
  const { targetThreadId } = link;
  if (targetThreadId) {
    const composer = await waitFor(() => find(isThreadComposer(targetThreadId)), signal);
    return { composer, fills: true, error: "Could not open the message box of this thread" };
  }
  const isCompact = getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
  if (isCompact && !isRootComposeVisible()) now().navigate.toCompose({ focusPrompt: true });
  if (isCompact || link.opensCompose || isRootComposeVisible()) {
    const composer = await waitFor(
      () => (isRootComposeVisible() ? find(isNewThreadComposer) : null),
      signal,
    );
    if (composer || isCompact) {
      return { composer, fills: true, error: "Could not open the new thread page" };
    }
  }
  // The popup opens on the link, or takes it over the draft it already holds.
  return { composer: find(isNewThreadComposer), fills: false };
}

/** Everything the link needs, or why it cannot open. Waits for what is still loading. */
async function resolveLink(
  link: ParsedPromptLink,
  now: () => Surroundings,
  signal: AbortSignal,
): Promise<ResolvedPromptLink | FailedPromptLink> {
  const [projectMatch, target] = await Promise.all([
    resolveProjectMatch(now().sdk, link.targetThreadId ? null : link.repo),
    findTarget(link, now, signal),
    link.provider && waitFor(() => now().providersState.status !== "loading", signal),
  ]);
  if (!projectMatch) return { link, title: "Could not load projects" };
  if (target.fills && !target.composer) return { link, title: target.error! };

  const provider = resolveProviderSelection(now().providersState, link.provider, link.model);
  const noun = link.strippedCount === 1 ? "character" : "characters";
  return {
    link,
    finalPrompt: formatPromptWithPr(link.prompt, link.pr),
    targetComposer: target.composer,
    fillsComposer: target.fills,
    matchedProjectId: projectMatch.projectId,
    matchedProjectName: projectMatch.projectName,
    providerId: provider.providerId,
    model: provider.model,
    warnings:
      link.strippedCount > 0
        ? [`Removed ${link.strippedCount} hidden Unicode ${noun} from this prompt link.`]
        : [],
    notices: [
      link.truncated ? "Prompt exceeded 8,000 characters and was truncated." : null,
      projectMatch.notice,
      provider.notice,
    ].filter((message) => message !== null),
  };
}

/** What BB applied instead of what the link asked for. */
function reconciledMessage(
  { providerId, model }: ResolvedPromptLink,
  applied: ComposerSelection | null,
  error: string | null,
): string | null {
  if (providerId && applied?.providerId && applied.providerId !== providerId) {
    return `Provider "${providerId}" was unavailable — using "${applied.providerId}".`;
  }
  if (model && applied?.model && applied.model !== model) {
    return `Model "${model}" is not available — fell back to "${applied.model}".`;
  }
  return error;
}

/** Puts the link where it goes, and calls `fail` when it could not. */
async function applyLink(
  resolved: ResolvedPromptLink,
  setNotice: (notice: PromptLinkNotice) => void,
  fail: (title: string) => void,
): Promise<void> {
  const { link, targetComposer, warnings, notices } = resolved;
  const initialBanner = buildSafetyMessages(link, warnings, notices);
  if (initialBanner) setNotice(initialBanner);
  const onReconciled: Reconciled = (applied, error) => {
    const message = reconciledMessage(resolved, applied, error);
    const merged = message && buildSafetyMessages(link, warnings, [...notices, message]);
    if (merged) setNotice(merged);
  };
  if (targetComposer && resolved.fillsComposer) {
    await fillComposer(targetComposer, resolved, onReconciled);
    return;
  }
  const onFailed = () => fail("Could not open the new thread window");
  if (!openInPopup(resolved, onReconciled, onFailed)) onFailed();
}

export default function PromptLinkDialog() {
  const { incoming, finishIncoming, notice, setNotice } = useIncomingLinks();
  const scopeProps = usePortalScopeProps();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const activeComposer = useActiveComposer();
  const composers = useComposers();
  const providersState = useProviders();
  const surroundings = useRef<Surroundings>(null);
  useLayoutEffect(() => {
    surroundings.current = { sdk, navigate, composers, activeComposer, providersState };
  });

  const [pendingConfirm, setPendingConfirm] = useState<ResolvedPromptLink | null>(null);
  const [isWaiting, setIsWaiting] = useState(false);
  const [failed, setFailed] = useState<readonly FailedPromptLink[]>([]);
  const fail = (link: ParsedPromptLink, title: string) =>
    setFailed((current) => [...current, { link, title }]);

  const arrive = useEffectEvent((result: ResolvedPromptLink | FailedPromptLink) => {
    setIsWaiting(false);
    if (!("finalPrompt" in result)) {
      fail(result.link, result.title);
    } else if (result.targetComposer && !isDraftEmpty(result.targetComposer.draft)) {
      setPendingConfirm(result);
      return;
    } else {
      void applyLink(result, setNotice, (title) => fail(result.link, title));
    }
    finishIncoming();
  });

  useEffect(() => {
    if (!incoming) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => setIsWaiting(true), WAIT_NOTICE_DELAY_MS);
    void resolveLink(incoming, () => surroundings.current!, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      window.clearTimeout(timer);
      return arrive(result);
    });
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [incoming]);

  useEffect(() => {
    if (!notice?.autoDismissMs) return;
    const timer = window.setTimeout(() => setNotice(null), notice.autoDismissMs);
    return () => window.clearTimeout(timer);
  }, [notice, setNotice]);

  const { mutate } = useTemplateChange();
  const confirmAndApply = async (resolved: ResolvedPromptLink, stashCurrentFirst: boolean) => {
    const { link, targetComposer: composer } = resolved;
    setPendingConfirm(null);
    finishIncoming();
    const mustStash = stashCurrentFirst && composer && !isDraftEmpty(composer.draft);
    if (mustStash && !(await stashComposerDraft({ composer, mutate }))) {
      fail(link, "Could not save your draft as a template");
      return;
    }
    await applyLink(resolved, setNotice, (title) => fail(link, title));
  };

  const failure = failed[0];
  const forgetFailure = () => setFailed((current) => current.slice(1));
  const retry = ({ link }: FailedPromptLink) => {
    forgetFailure();
    setIsWaiting(true);
    emitIncomingPromptLink(link);
  };

  return (
    <>
      {pendingConfirm ? (
        <ConfirmOverwriteDialog
          pending={pendingConfirm}
          onCancel={() => {
            setPendingConfirm(null);
            finishIncoming();
          }}
          onConfirm={(stashCurrentFirst) => void confirmAndApply(pendingConfirm, stashCurrentFirst)}
        />
      ) : null}
      {createPortal(
        <div
          {...scopeProps}
          className="pointer-events-none fixed left-1/2 top-[max(1rem,env(safe-area-inset-top))] z-50 flex w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 flex-col gap-2"
        >
          {notice ? (
            <PromptLinkBanner
              variant={notice.variant}
              icon={<Icon name={NOTICE_ICONS[notice.variant]} className="size-4" aria-hidden />}
              title={notice.title}
              dismissLabel="Dismiss notice"
              onDismiss={() => setNotice(null)}
            >
              {notice.messages.length > 0 ? (
                <AlertDescription className="text-xs">{notice.messages.join(" ")}</AlertDescription>
              ) : null}
            </PromptLinkBanner>
          ) : null}
          {incoming && isWaiting ? (
            <PromptLinkBanner
              variant="default"
              icon={<Spinner className="size-4" />}
              title="Opening prompt link"
              dismissLabel="Cancel prompt link"
              onDismiss={() => {
                setIsWaiting(false);
                finishIncoming();
              }}
            >
              <AlertDescription className="flex min-w-0 flex-col gap-2 text-xs">
                <span className="truncate">{incoming.prompt}</span>
                <Skeleton className="h-3 w-32" />
              </AlertDescription>
            </PromptLinkBanner>
          ) : null}
          {failure ? (
            <PromptLinkBanner
              variant="warning"
              icon={<Icon name="AlertTriangle" className="size-4" aria-hidden />}
              title={failure.title}
              dismissLabel="Dismiss prompt link"
              onDismiss={forgetFailure}
            >
              <AlertDescription className="flex flex-col items-start gap-2 text-xs">
                <span className="max-h-32 w-full select-text overflow-y-auto whitespace-pre-wrap break-words [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {failure.link.prompt}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => retry(failure)}
                  className="max-md:min-h-11 pointer-coarse:min-h-11"
                >
                  Retry
                </Button>
              </AlertDescription>
            </PromptLinkBanner>
          ) : null}
        </div>,
        document.body,
      )}
    </>
  );
}
