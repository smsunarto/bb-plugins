/**
 * A Change's review: GitHub's review threads and bb's findings as items with
 * one id each, the reader's drafts and checked items, all in the store by
 * ChangeKey so every client reads the same and a restart keeps them. A new
 * head moves each finding and draft past the edits above it, or marks it
 * outdated when its own lines changed; nothing is dropped.
 */
import { Effect } from "effect";
import type { FilePatch, Problem } from "../core/change.ts";
import { reviewTag, type ChangeKey } from "../core/ids.ts";
import {
  forgeItem,
  lineEdits,
  moveAnchor,
  type Anchor,
  type ChangeReview,
  type Conversation,
  type ConversationResult,
  type Draft,
  type DraftInput,
  type LineEdits,
  type ReviewItem,
  type BatchView,
  type Tray,
  type Viewer,
} from "../core/items.ts";
import { parseChangeKey, type ChangeDetail, type ReviewRevision } from "../core/review.ts";
import { FORGE_BACKOFF_MS } from "./forge-read.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { boundedCache } from "./bounded-cache.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** A conversation read answers the page again for this long, unless the pull request's head moved. */
export const CONVERSATION_FRESH_MS = 60_000;
/** Conversations kept for a stale answer; the oldest read is dropped past this. */
const CONVERSATIONS_KEPT = 50;

/**
 * A settle whose change between heads could not be read for now (its host
 * away or too slow) leaves that checkout's settles waiting this long, then
 * tries again in the background, doubling each time up to
 * SETTLE_BACKOFF_MAX_MS. A settle that reads from the host resets it.
 */
export const SETTLE_BACKOFF_MS = 60_000;
export const SETTLE_BACKOFF_MAX_MS = 16 * 60_000;
/** Checkouts whose settle back-off is kept; the oldest is forgotten past it. */
const BACKOFF_MAX = 256;

/** Paths per patch read: the host contract's limit is higher, the page's is this. */
const PATCH_CHUNK = 40;

type PatchesResult = { ok: true; value: { files: FilePatch[] } } | { ok: false; problem: Problem };

export type ReviewItemsDeps = {
  store: Store;
  sites: ForgeSites;
  share: Share;
  detail: (key: ChangeKey) => ChangeDetail;
  /** File patches between two commits of a host revision. */
  patches: (
    key: ChangeKey,
    revision: ReviewRevision,
    paths: readonly string[],
  ) => Effect.Effect<PatchesResult>;
  /** Hosts a forge read may go through, the Change's own first. */
  placementsFor: (key: ChangeKey) => ReturnType<Store["checkouts"]>;
  invalidate: (tags: readonly string[]) => void;
  /** Runs work no caller waits for. */
  fork: (work: Effect.Effect<void>) => void;
  now: () => number;
  /** The Change's batches as the tray and the card show them. */
  batches: (key: ChangeKey) => BatchView[];
  /** Who "You" is on the Change's pull request. */
  viewer: (key: ChangeKey) => Viewer | null;
};

const TRANSIENT = new Set<Problem["kind"]>([
  "host-offline",
  "auth",
  "rate-limited",
  "tool-missing",
  "no-site",
]);

/** Every Change a checkout has reads its edits from the same host: one settle back-off for them all. */
function backoffScope(key: ChangeKey, revision: ReviewRevision): string {
  return revision.source.kind === "host"
    ? JSON.stringify(["host", revision.source.hostId, revision.source.path])
    : JSON.stringify(["forge", key]);
}

/** The set's oldest member, or undefined when it is empty. */
const first = <T>(set: ReadonlySet<T>): T | undefined => set.values().next().value;

/** A file's edits keyed by its path at the old head, and its path at the new one. */
type FileEdits = Map<string, { edits: LineEdits; path: string }>;

function editsOf(files: readonly FilePatch[]): FileEdits {
  const map: FileEdits = new Map();
  for (const file of files) {
    // A patch cut short says nothing reliable about lines: everything in it counts as changed.
    const edits = file.truncated
      ? { deleted: true, removed: [], inserted: [] }
      : lineEdits(file.patch, file.kind === "deleted");
    map.set(file.previousPath ?? file.path, { edits, path: file.path });
  }
  return map;
}

/** An anchor at `head`, or null for outdated; `edits` null when the change between could not be read. */
function moved(anchor: Anchor, edits: FileEdits | null, head: string): Anchor | null {
  if (anchor.side === "LEFT") return { ...anchor, head };
  if (edits === null) return null;
  const file = edits.get(anchor.path);
  const next = moveAnchor(anchor, file?.edits, head);
  return next && file ? { ...next, path: file.path } : next;
}

/** Findings and drafts still anchored at an older head than the Change's. */
function behind(store: Store, key: ChangeKey, head: string) {
  return {
    findings: store
      .findings(key)
      .filter((item) => item.state === "open" && item.anchor.head !== head),
    drafts: store
      .drafts(key)
      .filter((draft) => draft.state === "pending" && draft.anchor.head !== head),
  };
}

/**
 * Each checkout's settles, by `backoffScope`: one at a time, so a
 * checkout's Changes ask its host for one change between heads at once.
 * Keys asked for meanwhile wait their turn; while the host is away they
 * wait for the back-off, then try again in the background.
 */
function createSettleGates(deps: {
  now: () => number;
  fork: (work: Effect.Effect<void>) => void;
  settle: (key: ChangeKey) => Effect.Effect<"away" | "read" | "moved", unknown>;
}) {
  type Gate = {
    waiting: Set<ChangeKey>;
    busy: boolean;
    retrying: boolean;
    until: number;
    delayMs: number;
  };
  const gates = boundedCache<string, Gate>(BACKOFF_MAX);
  const gateOf = (scope: string): Gate => {
    const found = gates.get(scope);
    if (found) return found;
    const gate: Gate = { waiting: new Set(), busy: false, retrying: false, until: 0, delayMs: 0 };
    gates.set(scope, gate);
    return gate;
  };

  /** One wave that finds the host away doubles the wait once, however many keys wait. */
  const backOff = (gate: Gate) => {
    gate.delayMs = gate.delayMs
      ? Math.min(gate.delayMs * 2, SETTLE_BACKOFF_MAX_MS)
      : SETTLE_BACKOFF_MS;
    gate.until = deps.now() + gate.delayMs;
    retryLater(gate);
  };

  /** The gate's waiting keys, one after another, until they are all settled or the host is away. */
  const drain = (gate: Gate) =>
    Effect.gen(function* () {
      for (let key = first(gate.waiting); key; key = first(gate.waiting)) {
        gate.waiting.delete(key);
        const outcome = yield* deps.settle(key).pipe(Effect.orElseSucceed(() => "moved" as const));
        if (outcome === "away") {
          gate.waiting.add(key);
          return backOff(gate);
        }
        if (outcome === "read") {
          gate.delayMs = 0;
          gate.until = 0;
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => (gate.busy = false))));

  /** Run the gate's waiting keys, unless one runs already; unless `now`, not before its back-off ends. */
  function run(gate: Gate, now: boolean): void {
    if (gate.busy || gate.waiting.size === 0) return;
    if (!now && deps.now() < gate.until) return retryLater(gate);
    gate.busy = true;
    deps.fork(drain(gate));
  }

  /** Once the back-off ends, the waiting keys try again, with no reader asking. */
  function retryLater(gate: Gate): void {
    if (gate.retrying) return;
    gate.retrying = true;
    deps.fork(
      Effect.sleep(Math.max(0, gate.until - deps.now())).pipe(
        Effect.ensuring(Effect.sync(() => (gate.retrying = false))),
        Effect.andThen(Effect.sync(() => run(gate, false))),
      ),
    );
  }

  return {
    /** Settle the key in its checkout's turn; unless `now`, once the checkout's back-off ends. */
    ask(scope: string, key: ChangeKey, now: boolean): void {
      const gate = gateOf(scope);
      gate.waiting.add(key);
      run(gate, now);
    },
    /** The checkout's back-off starts over. */
    reset(scope: string): void {
      const gate = gates.get(scope);
      if (!gate) return;
      gate.delayMs = 0;
      gate.until = 0;
    },
  };
}

export function createReviewItems(deps: ReviewItemsDeps) {
  const { store } = deps;
  /** Each Change's last conversation GitHub gave, for the pull request at `pr` ("number:head"). */
  const conversations = boundedCache<ChangeKey, { pr: string; at: number; value: Conversation }>(
    CONVERSATIONS_KEPT,
  );
  /** Each Change's last refused conversation read. */
  const refusals = new Map<ChangeKey, { at: number; problem: Problem }>();

  const headOf = (key: ChangeKey) => {
    const detail = deps.detail(key);
    return detail.state === "change" ? detail.revision : null;
  };

  /** What changed between `from` and the revision's head, for these paths; null when it cannot be read. */
  const editsSince = (key: ChangeKey, revision: ReviewRevision, from: string, paths: string[]) =>
    Effect.gen(function* () {
      if (paths.length === 0) return new Map() as FileEdits;
      if (revision.source.kind === "host") {
        const files: FilePatch[] = [];
        for (let start = 0; start < paths.length; start += PATCH_CHUNK) {
          const answer = yield* deps.patches(
            key,
            { ...revision, base: from },
            paths.slice(start, start + PATCH_CHUNK),
          );
          if (!answer.ok) return answer.problem;
          files.push(...answer.value.files);
        }
        return editsOf(files);
      }
      const parsed = parseChangeKey(key);
      if (parsed?.kind !== "gh") return null;
      const answer = yield* deps.sites
        .repoRead(
          { kind: "compare", repo: parsed.repo, base: from, head: revision.head },
          deps.placementsFor(key),
        )
        .pipe(Effect.result);
      if (answer._tag === "Failure") return answer.failure.problem;
      if (answer.success.kind !== "files") return null;
      const wanted = new Set(paths);
      return editsOf(
        answer.success.files.flatMap((entry) =>
          wanted.has(entry.file.previousPath ?? entry.file.path)
            ? [
                entry.patch ?? {
                  path: entry.file.path,
                  kind: entry.file.kind,
                  previousPath: entry.file.previousPath,
                  patch: "",
                  truncated: true,
                },
              ]
            : [],
        ),
      );
    });

  /**
   * Move what was anchored at `old` to the revision's head: "read" when the
   * change between was read, "moved" when nothing needed it, "away" when it
   * cannot be read yet.
   */
  const settleFrom = (
    key: ChangeKey,
    revision: ReviewRevision,
    old: string,
    items: ReviewItem[],
    drafts: Draft[],
  ) =>
    Effect.gen(function* () {
      const paths = new Set<string>();
      for (const each of [...items, ...drafts])
        if (each.anchor.side === "RIGHT") paths.add(each.anchor.path);
      const read = yield* editsSince(key, revision, old, [...paths]);
      // Away or refused for now: the next read tries again. Only a change that cannot be read at all outdates.
      if (read !== null && !(read instanceof Map) && TRANSIENT.has(read.kind))
        return "away" as const;
      const edits = read instanceof Map ? read : null;
      // The rows are this pass's own copies from the store: changed in place, then written back.
      for (const each of [...items, ...drafts]) {
        const anchor = moved(each.anchor, edits, revision.head);
        if (anchor) each.anchor = anchor;
        else each.state = "outdated";
      }
      store.putFindings(key, items);
      for (const draft of drafts) store.putDraft(key, draft);
      // With no line to move, nothing was asked of the host.
      return paths.size > 0 ? ("read" as const) : ("moved" as const);
    });

  /**
   * Bring every finding and draft to the Change's head. A host that is away
   * leaves them for the next try, from the first head it could not read;
   * any other failure to read the change between marks the touched ones
   * outdated rather than guess.
   */
  const settle = (key: ChangeKey) =>
    deps.share(
      `anchors:${key}`,
      Effect.gen(function* () {
        const revision = headOf(key);
        if (!revision) return "moved" as const;
        const { findings, drafts } = behind(store, key, revision.head);
        const olds = new Set([...findings, ...drafts].map((each) => each.anchor.head));
        let outcome: "away" | "read" | "moved" = "moved";
        let changed = false;
        for (const old of olds) {
          const items = findings.filter((item) => item.anchor.head === old);
          const mine = drafts.filter((draft) => draft.anchor.head === old);
          const step = yield* settleFrom(key, revision, old, items, mine);
          if (step === "away") {
            outcome = "away";
            break;
          }
          changed = true;
          if (step === "read") outcome = "read";
        }
        if (changed) deps.invalidate([reviewTag(key)]);
        return outcome;
      }),
    );

  const gates = createSettleGates({ now: deps.now, fork: deps.fork, settle });

  /** Settle in the background when anything is behind its head; unless `now`, not while its checkout backs off. */
  const settleBehind = (key: ChangeKey, now: boolean) => {
    const revision = headOf(key);
    if (!revision) return;
    const { findings, drafts } = behind(store, key, revision.head);
    if (findings.length === 0 && drafts.length === 0) return;
    gates.ask(backoffScope(key, revision), key, now);
  };
  /** Settle the Change in the background when anything is behind its head, unless its checkout backs off. */
  const settleIfBehind = (key: ChangeKey) => settleBehind(key, false);
  /** Try again: the Change's checkout's back-off starts over. */
  const resetBackoff = (key: ChangeKey) => {
    const revision = headOf(key);
    if (revision) gates.reset(backoffScope(key, revision));
  };

  /**
   * GitHub's threads sit at the pull request's head. A checkout ahead of it
   * shows them at its own head, moved past the commits between; the move is
   * read once per pair of heads, in the background, and the threads show at
   * the pull request's head until it lands.
   */
  const forgeEdits = new Map<string, FileEdits | null>();
  const forgeAt = (key: ChangeKey, prHead: string, items: ReviewItem[]): ReviewItem[] => {
    const revision = headOf(key);
    if (!revision || revision.source.kind !== "host" || revision.head === prHead) return items;
    if (items.length === 0) return items;
    const cacheKey = `${key}|${prHead}|${revision.head}`;
    if (!forgeEdits.has(cacheKey)) {
      deps.fork(
        Effect.ignore(
          deps.share(
            `forge-anchors:${cacheKey}`,
            Effect.gen(function* () {
              const paths = [...new Set(items.map((item) => item.anchor.path))];
              const read = yield* editsSince(key, revision, prHead, paths);
              // Away for now: the next read asks again.
              if (read !== null && !(read instanceof Map) && TRANSIENT.has(read.kind)) return;
              if (forgeEdits.size > 200) forgeEdits.clear();
              forgeEdits.set(cacheKey, read instanceof Map ? read : null);
              deps.invalidate([reviewTag(key)]);
            }),
          ),
        ),
      );
      return items;
    }
    const edits = forgeEdits.get(cacheKey) ?? null;
    return items.map((item) => {
      if (item.state !== "open") return item;
      const anchor = moved(item.anchor, edits, revision.head);
      return anchor ? { ...item, anchor } : { ...item, state: "outdated" };
    });
  };

  const review = (key: ChangeKey): ChangeReview => {
    const pr = store.forge(key).read?.value ?? null;
    const threads = store.threads(key);
    const dismissed = store.dismissed(key);
    const forgeItems = pr
      ? forgeAt(
          key,
          pr.headRefOid,
          (threads.read?.value ?? []).flatMap((thread) => forgeItem(thread, pr.headRefOid) ?? []),
        )
      : [];
    const items = [...store.findings(key), ...forgeItems].filter((item) => !dismissed.has(item.id));
    const ids = new Set(items.map((item) => item.id));
    return {
      items,
      drafts: store.drafts(key),
      selected: store.selected(key).filter((id) => ids.has(id)),
      runs: store.runs(key),
      forge: { at: threads.read?.at ?? null, problem: threads.problem },
      batches: deps.batches(key),
      tray: store.tray(key),
      viewer: deps.viewer(key),
    };
  };

  return {
    /** Stored state only; a Change behind its head settles in the background. */
    read(keys: readonly ChangeKey[]): Record<string, ChangeReview> {
      return Object.fromEntries(
        keys.map((key) => {
          settleIfBehind(key);
          return [key, review(key)];
        }),
      );
    },
    settleIfBehind,
    resetBackoff,
    /** Try again: the Change settles now, whatever its checkout's back-off, which starts over. */
    settleAgain(key: ChangeKey): void {
      resetBackoff(key);
      settleBehind(key, true);
    },
    /** The Change's items as the reader sees them now, dismissed ones left out. */
    items: (key: ChangeKey): ReviewItem[] => review(key).items,
    /** Dismisses a finding for good: it leaves the list, the count and the selection. Twice is once. */
    dismiss(key: ChangeKey, id: string): void {
      if (store.dismiss(key, id)) deps.invalidate([reviewTag(key)]);
    },
    setTray(key: ChangeKey, tray: Tray): void {
      if (store.setTray(key, tray)) deps.invalidate([reviewTag(key)]);
    },
    /** Saves a draft; the same client id twice is one draft, the second an edit. */
    saveDraft(key: ChangeKey, input: DraftInput): Draft {
      const before = store.draft(key, input.id);
      const sameAnchor =
        before !== null && JSON.stringify(before.anchor) === JSON.stringify(input.anchor);
      const now = deps.now();
      const draft: Draft = {
        ...input,
        state: sameAnchor ? before.state : "pending",
        createdAt: before?.createdAt ?? now,
        updatedAt:
          sameAnchor && before.body === input.body && before.replyTo === input.replyTo
            ? before.updatedAt
            : now,
      };
      if (store.putDraft(key, draft)) deps.invalidate([reviewTag(key)]);
      // The reader is writing on this head now: their draft moves whatever the back-off.
      settleBehind(key, true);
      return draft;
    },
    deleteDraft(key: ChangeKey, id: string): void {
      if (store.dropDraft(key, id)) deps.invalidate([reviewTag(key)]);
    },
    setSelected(key: ChangeKey, ids: readonly string[], selected: boolean): void {
      if (store.setSelected(key, ids, selected)) deps.invalidate([reviewTag(key)]);
    },
    /** A review thread's report replaces its earlier one; each finding gets `bb:<threadId>:<n>`. */
    report(
      threadId: string,
      summary: string,
      findings: readonly {
        priority: number;
        title: string;
        body: string;
        path: string;
        line: number;
        startLine?: number | undefined;
        side?: "LEFT" | "RIGHT" | undefined;
      }[],
    ): { key: ChangeKey; count: number } | null {
      const linked = store.run(threadId);
      if (!linked) return null;
      const { key, run } = linked;
      const createdAt = new Date(deps.now()).toISOString();
      const items = findings.map((finding, index): ReviewItem => {
        const start = finding.startLine ?? finding.line;
        return {
          id: `bb:${threadId}:${index + 1}`,
          origin: { kind: "bb", threadId },
          priority: finding.priority,
          title: finding.title,
          body: finding.body,
          anchor: {
            path: finding.path,
            line: Math.max(start, finding.line),
            startLine: start === finding.line ? null : Math.min(start, finding.line),
            side: finding.side ?? "RIGHT",
            head: run.head,
          },
          state: "open",
          url: null,
          createdAt,
          replies: [],
        };
      });
      store.replaceFindings(key, threadId, items);
      store.putRun(key, {
        ...run,
        state: "reported",
        summary: summary.trim() || null,
        findings: items.length,
      });
      deps.invalidate([reviewTag(key)]);
      settleIfBehind(key);
      return { key, count: items.length };
    },
    /** A review thread stopped: one that never reported ended without findings, or failed. */
    runEnded(threadId: string, failed: boolean): void {
      const linked = store.run(threadId);
      if (!linked || linked.run.state !== "running") return;
      store.putRun(linked.key, { ...linked.run, state: failed ? "failed" : "finished" });
      deps.invalidate([reviewTag(linked.key)]);
    },
    /**
     * The pull request's conversation, through any site that can see it. A
     * read under a minute old for the same head answers again, and a refused
     * read falls back to the last one GitHub gave, marked stale. After GitHub
     * rate-limits, it is not asked again until the forge read would retry.
     */
    conversation: (key: ChangeKey) =>
      Effect.gen(function* () {
        const parsed = parseChangeKey(key);
        const pr = store.forge(key).read?.value ?? null;
        if (parsed?.kind !== "gh" || !pr)
          return {
            ok: false,
            problem: { kind: "moved", detail: "This Change has no pull request yet." },
          } satisfies ConversationResult;
        const id = `${pr.number}:${pr.headRefOid}`;
        const kept = conversations.get(key);
        const last = kept?.pr.startsWith(`${pr.number}:`) ? kept : null;
        if (last && last.pr === id && deps.now() - last.at < CONVERSATION_FRESH_MS)
          return {
            ok: true,
            readAt: last.at,
            stale: null,
            ...last.value,
          } satisfies ConversationResult;
        const refusedWith = (problem: Problem): ConversationResult =>
          last
            ? { ok: true, readAt: last.at, stale: problem, ...last.value }
            : { ok: false, problem };
        const refused = refusals.get(key);
        if (refused?.problem.kind === "rate-limited" && deps.now() - refused.at < FORGE_BACKOFF_MS)
          return refusedWith(refused.problem);
        const read = yield* deps
          .share(
            `conversation:${key}`,
            deps.sites.repoRead(
              { kind: "timeline", repo: parsed.repo, number: pr.number },
              deps.placementsFor(key),
            ),
          )
          .pipe(Effect.result);
        if (read._tag === "Failure") {
          refusals.set(key, { at: deps.now(), problem: read.failure.problem });
          return refusedWith(read.failure.problem);
        }
        const value: Conversation =
          read.success.kind === "timeline"
            ? { description: read.success.description, items: read.success.items }
            : { description: null, items: [] };
        const at = deps.now();
        refusals.delete(key);
        conversations.set(key, { pr: id, at, value });
        return { ok: true, readAt: at, stale: null, ...value } satisfies ConversationResult;
      }),
  };
}

export type ReviewItems = ReturnType<typeof createReviewItems>;
