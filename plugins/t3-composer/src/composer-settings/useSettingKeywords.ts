import { applyPick, PopupPicksContext, type PopupPicks } from "../new-thread/saved-picks";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  experimental_useComposerRenderer as useComposerRenderer,
  experimental_useProviders as useProviders,
  useSdk,
  type ComposerSelection,
  type ComposerDraftSnapshot,
  type PluginBrowserBbSdk,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { hiddenProjectIds } from "../captain-projects/hidden-projects";
import { useComposerHandle } from "../composer-handle";
import {
  currentPlaces,
  useCurrentPlaces,
  useHeldPlaces,
  type PlaceLists,
} from "../machine-picker/machine-data";
import { pickableHosts } from "../machine-picker/machine-options";
import { listedModelName, useListedProviders, type CatalogProvider } from "../model-picker/catalog";
import { isSideChatComposer } from "../side-chat-composer";
import type { StarredModel } from "../starred-models/contract";
import { useStarredModels } from "../starred-models/useStarredModels";
import { applyMachine } from "./apply-machine";
import {
  completedKeywords,
  followEdit,
  hasLetter,
  keywordSelection,
  standsAt,
  cutKeywords,
  type KeywordMatch,
  type KeywordRequest,
  type KeywordSources,
} from "./setting-keywords";

type Removal = ReturnType<typeof cutKeywords>;
/**
 * A word waiting in the draft: undecided until a list that could claim it loads, or an effort
 * (`held`) waiting for an undecided word before it, which may name the model it is meant for.
 */
type PendingKeyword = { match: KeywordMatch; until: number; held?: true };

function intactKeywords(
  unresolved: PendingKeyword[],
  previous: string,
  draft: ComposerDraftSnapshot,
) {
  const now = Date.now();
  return unresolved.flatMap((pending) => {
    // A held effort outlasts the word it waits for, then applies without it.
    const at =
      (pending.held || pending.until > now) && followEdit(pending.match, previous, draft.text);
    return at && at.to < draft.text.length && standsAt(draft, at)
      ? [{ ...pending, match: at }]
      : [];
  });
}

type Providers = readonly CatalogProvider[];

/**
 * Efforts a provider's models offer that its own `reasoningLevels` leave out. A model's levels
 * are known only once its catalog is read, too late for a word typed in a new composer or right
 * after the model's, so they are named here; BB still decides whether the model has the effort.
 */
const UNDECLARED_LEVELS: Partial<Record<string, readonly string[]>> = {
  codex: ["persistent"],
  nanocode: ["persistent"],
};

/** How long after a failed read of the stars the first retry waits; each later one waits twice as long. */
const STAR_RETRY_MS = 5_000;
const STAR_RETRIES = 5;

/**
 * Applies setting keywords typed in the draft. When a space finishes `#high`, `#opus`,
 * `#bb-plugins` or `#dev-pc`, the word is decided at once against the lists that are current,
 * which are read when the composer mounts and kept current. A model, reasoning or permission
 * keyword is removed at once; a project or machine keyword stays in the draft until BB has
 * applied it, so a message sent before then names it rather than switching unseen. A word no
 * loaded list claims stays as typed. Only a newly opened popup, or a phone's New thread page,
 * waits briefly for missing lists; an effort typed after a waiting word waits with it, so
 * `#astra #persistent ` sets the model first.
 */
export function useSettingKeywords() {
  const composer = useComposerHandle();
  const sdk = useSdk();
  const { showError } = useComposerRenderer();
  // Reasoning levels come from every ready provider, as before; a starred model only from the
  // providers bb's own picker offers, none disabled in Settings, null until the machine answers.
  const { status: directoryStatus, providers: directory } = useProviders();
  const offered = useListedProviders(composer);
  // Read now, so they are in hand when a `#` word is finished, and again whenever the project
  // and machine lists are, on focus or a reconnect.
  const stars = useStarredModels();
  useHeldPlaces(() => void stars.refetch());
  // Settings apply in the order typed, each after the one before has settled.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const mounted = useRef(true);
  // The text the last scan saw, and the text this hook's own removal of keywords leaves.
  const seen = useRef<string | null>(null);
  const removal = useRef<Removal | null>(null);
  // The project and machine words waiting for their setting to land, each followed through
  // every edit since it was decided, and null once an edit has touched it.
  const waiting = useRef(new Set<Waiting>());
  const text = composer.draft.text;
  const popup = useContext(PopupPicksContext);
  // A phone's New thread page starts as cold as the popup does.
  const picksPlace = composer.scope.kind === "new-thread" && !isSideChatComposer(composer);
  const compactPage = useIsCompactViewport() && picksPlace;
  const waitsForLists = popup !== null || compactPage;
  const { projects, hosts } = useCurrentPlaces(waitsForLists);
  const unresolved = useRef<PendingKeyword[]>([]);
  const [heldUntil, setHeldUntil] = useState<number | null>(null);

  // Read when a batch starts applying, so it starts from what the batch before it applied.
  const currentSelection = useEffectEvent(() => composer.selection ?? null);
  const sources = useEffectEvent((): KeywordSources => ({
    ...keywordSources(
      directoryStatus === "ready" ? directory : null,
      offered,
      stars.current ? stars.models : null,
    ),
    ...placeSources(currentPlaces(), picksPlace),
  }));

  function trackEdits(previous: string) {
    const cuts = removal.current;
    removal.current = null;
    // Our own deletion may span several separate ranges. A single diff
    // would wrongly discard every unresolved word between the outer cuts.
    if (cuts && cuts.next.text === text) {
      for (const entry of waiting.current) if (entry.at) entry.at = cuts.move(entry.at);
      unresolved.current = unresolved.current.map((pending) => ({
        ...pending,
        match: cuts.move(pending.match),
      }));
      return [];
    }
    for (const entry of waiting.current) {
      entry.at = entry.at && followEdit(entry.at, previous, text);
    }
    // A cold popup can be the first composer mounted. Follow only new tokens
    // through edits, never reinterpret old drafts or act on a late reconnect.
    unresolved.current = intactKeywords(unresolved.current, previous, composer.draft);
    return completedKeywords(previous, composer.draft);
  }

  const scan = useEffectEvent(() => {
    const previous = seen.current;
    seen.current = text;
    // A draft the composer opens with was typed before it; its words are not decided again.
    if (previous === null || (previous === text && !unresolved.current.length)) return;
    const finished = trackEdits(previous);
    const pending = unresolved.current;
    // A composer with no pickers (bb 0.52's Bulk reply, the "threads" scope) has nothing a
    // word could set, so every word stays as typed.
    if (composer.selection === null) return;

    if (!finished.length && !pending.length) return;
    const known = sources();
    const loading = waitsForLists && (!known.starredModels || !known.projects || !known.machines);
    unresolved.current = [];
    const candidates: PendingKeyword[] = [
      ...pending,
      ...finished.map((match) => ({ match, until: Date.now() + 5000 })),
    ];
    const decided = candidates.flatMap(({ match, until }) => {
      const request = keywordSelection(match.word, known);
      if (!request) {
        if (loading && hasLetter(match.word)) unresolved.current.push({ match, until });
        return [];
      }
      const setsEffort = "selection" in request && request.selection.reasoningLevel !== undefined;
      if (setsEffort && !known.starredModels && unresolved.current.length > 0) {
        unresolved.current.push({ match, until, held: true });
        return [];
      }
      return [{ match, request }];
    });
    const held = unresolved.current.find((entry) => entry.held);
    setHeldUntil(held?.until ?? null);
    if (decided.length === 0) return;
    // A project or machine word waits in the draft for its setting to land.
    removeKeywords(
      composer,
      decided.filter(({ request }) => !request.place).map(({ match }) => match),
      removal,
    );
    const batch = decided.map(({ match, request }) => {
      const entry: Waiting | null = request.place ? { at: match } : null;
      if (entry) waiting.current.add(entry);
      return { request, entry };
    });
    const context: ApplyContext = {
      popup,
      sdk,
      composer,
      showError,
      live: () => mounted.current,
      settled: (entry, landed) => {
        waiting.current.delete(entry);
        if (landed) removeLanded(composer, entry, seen.current, removal);
      },
    };
    queue.current = queue.current.then(() => applyRequests(context, currentSelection(), batch));
  });

  // A list arriving can complete a decision for an intact new-thread token.
  useEffect(
    () => scan(),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps -- scan reads the latest text and lists via useEffectEvent.
    [text, directoryStatus, directory, offered, stars.current, stars.models, projects, hosts],
  );

  // No list arrived for the word a held effort waits on: scan again, which applies the effort.
  useEffect(() => {
    if (heldUntil === null) return;
    // Past the wait, not on it: a timer may fire a moment early.
    const timer = setTimeout(() => scan(), Math.max(0, heldUntil - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [heldUntil]);

  // Until the server's stars are read, no project or machine word can be decided, so a failed
  // first read is retried a few times, besides on focus and a reconnect.
  const [starRetries, setStarRetries] = useState(0);
  const retryStars = useEffectEvent(() => {
    void stars.refetch().finally(() => {
      if (mounted.current) setStarRetries((count) => count + 1);
    });
  });
  const starsMissing = !stars.current && stars.failed;
  useEffect(() => {
    if (!starsMissing || starRetries >= STAR_RETRIES) return;
    const timer = setTimeout(retryStars, STAR_RETRY_MS * 2 ** starRetries);
    return () => clearTimeout(timer);
  }, [starsMissing, starRetries]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
}

/** Removes words just decided, where they were found, and notes the text that leaves. */
function removeKeywords(
  composer: PluginComposerApi,
  matches: readonly KeywordMatch[],
  removal: { current: Removal | null },
) {
  if (matches.length === 0) return;
  composer.replace((current) => {
    const present = matches.filter((match) => standsAt(current, match));
    if (present.length === 0) return current;
    removal.current = cutKeywords(current, present);
    return removal.current.next;
  });
}

/** A decided project or machine word, where it is now, or null once an edit has touched it. */
interface Waiting {
  at: KeywordMatch | null;
}

/**
 * Removes the very occurrence whose setting landed, followed through any edit made since the
 * last scan; nothing when that occurrence was deleted or edited, whatever copies remain.
 */
function removeLanded(
  composer: PluginComposerApi,
  entry: Waiting,
  scanned: string | null,
  removal: { current: Removal | null },
) {
  composer.replace((current) => {
    const at =
      entry.at && scanned !== null ? followEdit(entry.at, scanned, current.text) : entry.at;
    if (!at || !standsAt(current, at)) return current;
    removal.current = cutKeywords(current, [at]);
    return removal.current.next;
  });
}

interface ApplyContext {
  popup: PopupPicks | null;
  sdk: Pick<PluginBrowserBbSdk, "environments" | "projects">;
  composer: PluginComposerApi;
  showError: (message: string) => void;
  /** Whether the composer is still mounted; one that went applies nothing more. */
  live: () => boolean;
  /** A project or machine request is done: `landed` when BB applied it as asked. */
  settled: (entry: Waiting, landed: boolean) => void;
}

/** Applies one scan's requests in the order typed, each from what the one before applied. */
async function applyRequests(
  context: ApplyContext,
  start: ComposerSelection | null,
  batch: readonly { request: KeywordRequest; entry: Waiting | null }[],
) {
  let current = start;
  for (const { request, entry } of batch) {
    if (!context.live()) return;
    // oxlint-disable-next-line no-await-in-loop -- each setting applies after the one before has settled.
    const { applied, error } = await applyRequest(context, current, request);
    if (!context.live()) return;
    if (error) context.showError(error);
    if (entry) context.settled(entry, !error && applied !== null);
    if (applied) current = applied;
  }
}

function applyRequest(
  { sdk, composer, live, popup }: ApplyContext,
  current: ComposerSelection | null,
  request: KeywordRequest,
): Promise<{ applied: ComposerSelection | null; error: string | null }> {
  if ("error" in request) return Promise.resolve({ applied: null, error: request.error });
  if ("machine" in request) return applyMachine(sdk, composer, current, request.machine, live);
  return applyPick(composer, popup, current, request.selection);
}

/** The projects and machines the new-thread pickers offer, Captains' projects left out. */
function placeSources(places: PlaceLists, editable: boolean): Partial<KeywordSources> {
  const hidden = new Set(hiddenProjectIds());
  return {
    placementEditable: editable,
    projects: places.projects
      ?.filter((project) => !hidden.has(project.id) && project.kind !== "personal")
      .map(({ id, name }) => ({ id, name })),
    machines:
      places.hosts &&
      pickableHosts(places.hosts).map((host) => ({
        id: host.id,
        name: host.name,
        connected: host.status === "connected",
      })),
  };
}

/** Each list is null while it loads, which leaves it, and every list after it, undecided. */
function keywordSources(
  directory: Providers | null,
  offered: Providers | null,
  starred: readonly StarredModel[] | null,
): KeywordSources {
  const available = (providers: Providers) => providers.filter((provider) => provider.available);
  if (!directory) return {};
  const reasoningLevels = new Set(
    available(directory).flatMap((provider) =>
      (provider.reasoningLevels ?? [])
        .map((level) => level.id)
        .concat(UNDECLARED_LEVELS[provider.id] ?? []),
    ),
  );
  if (!offered || !starred) return { reasoningLevels };
  const providerIds = new Set(available(offered).map((provider) => provider.id));
  return {
    reasoningLevels,
    starredModels: starred
      .filter((entry) => providerIds.has(entry.providerId))
      .map((entry) => ({
        providerId: entry.providerId,
        model: entry.model,
        label: listedModelName(entry.providerId, entry.model),
      })),
  };
}
