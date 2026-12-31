import { useTemplateChange } from "../templates/useTemplateChange";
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
  type ComposerDraftSnapshot,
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
import { areDraftsEqual, isDraftEmpty } from "../../core/draft";
import { applySelection } from "../composer/apply-selection";
import { currentPlaces } from "../machine-picker/machine-data";
import { stashComposerDraft } from "../templates/events";
import { isSideChatComposer } from "../composer/side-chat-composer";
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
} from "../../core/prompt-link-url";

/** How long a slow read or a page that is still opening may hold a link up. */
const WAIT_LIMIT_MS = 8_000;
/** A link that opens sooner says nothing about waiting. */
const WAIT_NOTICE_DELAY_MS = 300;

interface ResolvedPromptLink {
  link: ParsedPromptLink;
  finalPrompt: string;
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
  signal: AbortSignal,
): Promise<ProjectMatch | null> {
  if (!repo) return { projectId: null, projectName: null, notice: null };
  const list = () => {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    const timer = setTimeout(stop, WAIT_LIMIT_MS / 2);
    signal.addEventListener("abort", stop);
    return sdk.projects.list({ signal: attempt.signal }).finally(() => clearTimeout(timer));
  };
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

interface Progress {
  /** The prompt is in the composer. */
  onFilled: () => void;
  onReconciled: (applied: ComposerSelection | null, error: string | null) => void;
}

// Security invariant: never auto-send, never alter/escalate permissionMode.
async function fillComposer(
  composer: PluginComposerApi,
  { link, finalPrompt, matchedProjectId, providerId, model }: ResolvedPromptLink,
  { onFilled, onReconciled }: Progress,
): Promise<void> {
  composer.replace({ text: finalPrompt, mentions: [] });
  composer.focus();
  onFilled();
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

/** Opens the popup on the link, and says whether it did. */
function openInPopup(
  { finalPrompt, matchedProjectId, providerId, model }: ResolvedPromptLink,
  replaces: ComposerDraftSnapshot | undefined,
  { onFilled, onReconciled }: Progress,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const opening = new AbortController();
    const end = (isOpen: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onFailed);
      if (!isOpen) opening.abort();
      resolve(isOpen);
    };
    const onFailed = () => end(false);
    const timer = setTimeout(onFailed, WAIT_LIMIT_MS);
    signal.addEventListener("abort", onFailed);
    const promptLink: PromptLinkSeed = {
      text: finalPrompt,
      replaces,
      projectId: matchedProjectId,
      providerId,
      model,
      signal: opening.signal,
      onShown: () => {
        onFilled();
        end(true);
      },
      onFailed,
      onApplied: onReconciled,
    };
    const isUnheard = window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", {
        cancelable: true,
        detail: { projectId: matchedProjectId, source: "command", promptLink },
      }),
    );
    if (isUnheard) onFailed();
  });
}

type Answer = "cancel" | "replace" | "save";

function ConfirmOverwriteDialog({
  pending,
  onAnswer,
}: {
  pending: ResolvedPromptLink;
  onAnswer: (answer: Answer) => void;
}) {
  const hiddenCount = pending.link.strippedCount;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onAnswer("cancel");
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
            onClick={() => onAnswer("cancel")}
            className="max-md:min-h-11 pointer-coarse:min-h-11"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-t3-prompt-link-stash-replace=""
            onClick={() => onAnswer("save")}
            className="max-md:min-h-11 pointer-coarse:min-h-11"
          >
            Save template &amp; replace
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-t3-prompt-link-replace=""
            onClick={() => onAnswer("replace")}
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
        // On a touch screen a lone title is lower than the button beside it.
        className="pointer-events-auto content-center shadow-lg max-md:min-h-14 pointer-coarse:min-h-14"
      >
        {icon}
        <AlertTitle className="text-xs">{title}</AlertTitle>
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
  mutate: ReturnType<typeof useTemplateChange>["mutate"];
}

interface Target {
  composer: PluginComposerApi | null;
  /** Whether the link fills that composer itself. Otherwise the popup opens on it. */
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
    // The popup does not open over that page.
    if (composer || isCompact || isRootComposeVisible()) {
      return { composer, fills: true, error: "Could not open the new thread page" };
    }
  }
  // The popup opens on the link, or takes it over the draft it already holds.
  return { composer: find(isNewThreadComposer), fills: false };
}

/** Everything the link asks for, or null when the projects could not be read. */
async function resolveLink(
  link: ParsedPromptLink,
  now: () => Surroundings,
  signal: AbortSignal,
): Promise<ResolvedPromptLink | null> {
  const [projectMatch] = await Promise.all([
    resolveProjectMatch(now().sdk, link.targetThreadId ? null : link.repo, signal),
    link.provider && waitFor(() => now().providersState.status !== "loading", signal),
  ]);
  if (!projectMatch) return null;
  const provider = resolveProviderSelection(now().providersState, link.provider, link.model);
  const noun = link.strippedCount === 1 ? "character" : "characters";
  return {
    link,
    finalPrompt: formatPromptWithPr(link.prompt, link.pr),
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

interface LinkContext {
  now: () => Surroundings;
  /** Aborted when the link is cancelled. */
  signal: AbortSignal;
  /** Asks whether the link may replace the draft that is there. */
  ask: (resolved: ResolvedPromptLink) => Promise<Answer>;
  setNotice: (notice: PromptLinkNotice) => void;
}

/** A draft the person let a link replace, and whether it still has to be saved. */
interface GivenDraft {
  key: string;
  draft: ComposerDraftSnapshot;
  mustSave: boolean;
}

/**
 * Where the link goes, once no draft is in its way, or why it ends here: null when it was
 * cancelled. Looks again after each wait on the person or a save, so no draft goes unasked.
 */
async function findRoom(
  resolved: ResolvedPromptLink,
  context: LinkContext,
  given?: GivenDraft,
): Promise<Target | string | null> {
  const { now, signal, ask } = context;
  const target = await findTarget(resolved.link, now, signal);
  const { composer, fills, error } = target;
  if (signal.aborted) return null;
  if (fills && !composer) return error!;
  if (!composer || isDraftEmpty(composer.draft)) return target;

  const { key, draft } = composer;
  if (given?.key !== key || !areDraftsEqual(given.draft, draft)) {
    const answer = await ask(resolved);
    if (answer === "cancel") return null;
    return findRoom(resolved, context, { key, draft, mustSave: answer === "save" });
  }
  if (!given.mustSave) return target;
  if (!(await stashComposerDraft({ composer, mutate: now().mutate }))) {
    return "Could not save your draft as a template";
  }
  return findRoom(resolved, context, { ...given, mustSave: false });
}

/** Takes one link from its reads to a composer, and says why it could not. */
async function openLink(link: ParsedPromptLink, context: LinkContext): Promise<string | null> {
  const { now, signal, setNotice } = context;
  const resolved = await resolveLink(link, now, signal);
  if (!resolved) return "Could not load projects";
  const target = await findRoom(resolved, context);
  if (target === null || typeof target === "string") return target;

  const { warnings, notices } = resolved;
  const showNotice = (more: readonly string[]) => {
    const notice = buildSafetyMessages(link, warnings, [...notices, ...more]);
    if (notice) setNotice(notice);
  };
  const progress: Progress = {
    onFilled: () => showNotice([]),
    onReconciled: (applied, refusal) => {
      const message = reconciledMessage(resolved, applied, refusal);
      if (message) showNotice([message]);
    },
  };
  if (target.composer && target.fills) {
    await fillComposer(target.composer, resolved, progress);
    return null;
  }
  const isOpen = await openInPopup(resolved, target.composer?.draft, progress, signal);
  return isOpen ? null : "Could not open the new thread window";
}

/** Opens one link, and holds what that needs from BB only until it has ended. */
function LinkOpener({
  link,
  setIsWaiting,
  setNotice,
  onEnd,
}: {
  link: ParsedPromptLink;
  setIsWaiting: (isWaiting: boolean) => void;
  setNotice: (notice: PromptLinkNotice) => void;
  onEnd: (error: string | null) => void;
}) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const activeComposer = useActiveComposer();
  const composers = useComposers();
  const providersState = useProviders();
  const { mutate } = useTemplateChange();
  const surroundings = useRef<Surroundings>(null);
  useLayoutEffect(() => {
    surroundings.current = { sdk, navigate, composers, activeComposer, providersState, mutate };
  });
  const [question, setQuestion] = useState<{
    resolved: ResolvedPromptLink;
    answer: (answer: Answer) => void;
  } | null>(null);
  const end = useEffectEvent(onEnd);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const waitSoon = () => window.setTimeout(() => setIsWaiting(true), WAIT_NOTICE_DELAY_MS);
    let timer = waitSoon();
    const ask = async (resolved: ResolvedPromptLink) => {
      window.clearTimeout(timer);
      setIsWaiting(false);
      const answer = await new Promise<Answer>((resolve) =>
        setQuestion({ resolved, answer: resolve }),
      );
      setQuestion(null);
      timer = waitSoon();
      return answer;
    };
    void openLink(link, { now: () => surroundings.current!, signal, ask, setNotice }).then(
      (error) => signal.aborted || end(error),
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [link, setIsWaiting, setNotice]);

  return (
    question && <ConfirmOverwriteDialog pending={question.resolved} onAnswer={question.answer} />
  );
}

export default function PromptLinkDialog() {
  // One link opens at a time, on its own turn. The others wait behind it until it has ended.
  const [{ turn, links }, setQueue] = useState<{
    turn: number;
    links: readonly ParsedPromptLink[];
  }>({ turn: 0, links: [] });
  const [notice, setNotice] = useState<PromptLinkNotice | null>(null);
  const [isWaiting, setIsWaiting] = useState(false);
  const [failed, setFailed] = useState<readonly FailedPromptLink[]>([]);
  const scopeProps = usePortalScopeProps();
  const incoming = links[0];

  useEffect(() => {
    const receive = () => {
      const received = takePromptLinks();
      if (received.length > 0) {
        setQueue((queue) => ({ ...queue, links: [...queue.links, ...received] }));
      }
      const nextNotice = takePromptLinkNotice();
      if (nextNotice) setNotice(nextNotice);
    };
    window.addEventListener(PROMPT_LINK_EVENT, receive);
    receive();
    return () => window.removeEventListener(PROMPT_LINK_EVENT, receive);
  }, []);

  useEffect(() => {
    if (!notice?.autoDismissMs) return;
    const timer = window.setTimeout(() => setNotice(null), notice.autoDismissMs);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const endedTurn = useRef(-1);
  const endTurn = (error: string | null) => {
    // A link can be cancelled just as it ends.
    if (endedTurn.current === turn) return;
    endedTurn.current = turn;
    setIsWaiting(false);
    if (error && incoming) setFailed((current) => [...current, { link: incoming, title: error }]);
    setQueue((queue) => ({ turn: queue.turn + 1, links: queue.links.slice(1) }));
  };
  const failure = failed[0];
  const forgetFailure = () => setFailed((current) => current.slice(1));
  const retry = ({ link }: FailedPromptLink) => {
    forgetFailure();
    if (!incoming) setIsWaiting(true);
    emitIncomingPromptLink(link);
  };

  return (
    <>
      {incoming ? (
        <LinkOpener
          key={turn}
          link={incoming}
          setIsWaiting={setIsWaiting}
          setNotice={setNotice}
          onEnd={endTurn}
        />
      ) : null}
      {(notice || (incoming && isWaiting) || failure) &&
        createPortal(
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
                  <AlertDescription className="text-xs">
                    {notice.messages.join(" ")}
                  </AlertDescription>
                ) : null}
              </PromptLinkBanner>
            ) : null}
            {incoming && isWaiting ? (
              <PromptLinkBanner
                variant="default"
                icon={<Spinner className="size-4" />}
                title="Opening prompt link"
                dismissLabel="Cancel prompt link"
                onDismiss={() => endTurn(null)}
              >
                <AlertDescription className="flex min-w-0 flex-col gap-2 text-xs">
                  <span title={incoming.prompt} className="truncate">
                    {incoming.prompt}
                  </span>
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
