/**
 * The guided diff's runs. Opening a Change's review page claims one hidden
 * guide run for it, once, in a store transaction; any number of clients and
 * tabs claim it once. Runs start in the order they were claimed, at most
 * `MAX_RUNS` at a time per server; the rest wait. The server resolves the
 * revision and gives the run the file list; the agent reads the diff itself
 * and reports with `source_control_write_guide`, which accepts only those
 * paths. A run whose thread ends without a guide fails with the run's last
 * message or error, on the thread's event or on the next read after a
 * restart. A Change with no files starts no run. Nothing on the server
 * retries: a written guide carries forward until someone asks for a rewrite,
 * and a failed or empty one runs again on Try again, or when a page opens the
 * Change at another head than the one it was tried at.
 */
import type {
  BbPluginApi,
  PluginAgentConfigurationContext,
  PluginAgentToolContext,
} from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { Effect, Option } from "effect";
import { z } from "zod";
import type { Problem } from "../core/change.ts";
import {
  EMPTY_GUIDE_VIEW,
  ENDED_SILENT,
  type Guide,
  type GuidePhase,
  type GuideView,
} from "../core/guide.ts";
import { guideTag, type ChangeKey } from "../core/ids.ts";
import {
  parseChangeKey,
  type ChangeDetail,
  type ChangeFile,
  type FilesResult,
  type ReviewRevision,
} from "../core/review.ts";
import { noThreadIn, parsePathChangeKey, reviewedByThreadIn } from "../core/checkout-work.ts";
import type { RunsAt } from "./path-changes.ts";
import { CHECKOUT_GONE } from "./review-change.ts";
import { changeHome, fenced, inlineCode, quote } from "./review-start.ts";
import type { WorktreeHost } from "./worktree-host.ts";
import type { GuideRow, Store } from "./store.ts";

const files = instructionFiles(import.meta.url);

export const WRITE_GUIDE = "source_control_write_guide";
/** Guide runs one server starts at once; the rest wait in the order they were asked for. */
export const MAX_RUNS = 2;
/** Checkouts of one host that runs an earlier version left read at once to hand them over. */
export const GUIDE_RECOVERY_READS = 2;
/** Files listed in the prompt; a bigger change lists these and says how many more. */
const PROMPT_FILES = 1000;
/** Above this many files the prompt lists directories, each with its count and size. */
const LIST_BY_DIRECTORY = 80;

const RUNNING = new Set(["pending", "starting", "active", "stopping"]);

/** The guide runs' provider and model; either left out takes the project's default. */
export type GuideModel = { providerId?: string; model?: string };

const unavailable = (detail: string): Problem => ({ kind: "unavailable", detail });

/**
 * A problem as a guide run reports it: "moved" only when the branch's
 * checkout has no thread any more; the reads' other "moved" reasons (not on
 * GitHub, a newer pull request head, an unknown source) never were there.
 */
export function guideProblem(problem: Problem): Problem {
  return problem.kind === "moved" && problem.detail !== CHECKOUT_GONE
    ? unavailable(problem.detail)
    : problem;
}
const failedAt = (detail: string): Problem => ({ kind: "failed", site: "bb", detail });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What an earlier version stored for every run that ended without a guide, whatever the cause. */
const LEGACY_ENDED = "The guide run ended without writing a guide.";
/** A read of one checkout that runs claimed right after it may start from: one `batch` per read. */
export type CheckoutRead = { hostId: string; path: string; batch: symbol };

/** Characters of the run's last message kept; it is stored and sent to every client. */
const SAID_CHARS = 400;
/** How long a stopped run's last message is waited for before the run fails without it. */
export const OUTPUT_DEADLINE_MS = 10_000;

/** One line of what a run said: whitespace collapsed, a leading glyph such as ⚠ dropped, capped. */
export function oneLine(text: string): string {
  const line = text
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^[^\p{L}\p{N}"'“(]+/u, "");
  return line.length > SAID_CHARS ? `${line.slice(0, SAID_CHARS - 1).trimEnd()}…` : line;
}

/** How a run that wrote no guide ended: the turn's error, else its last message. */
export type RunEnd = { error?: string | null; said?: string | null };

/** The failure a run that ended without a guide shows: what it said, never a guess. */
export function endedProblem(end: RunEnd): Problem {
  const error = end.error ? oneLine(end.error) : "";
  if (error) return failedAt(`The guide run failed: ${error}`);
  const said = end.said ? oneLine(end.said) : "";
  if (said) return failedAt(`The guide run stopped without a guide. Its last message: “${said}”`);
  return failedAt(ENDED_SILENT);
}

// ── The prompt ─────────────────────────────────────────────────────────

function fileLine(file: ChangeFile): string {
  const from = file.previousPath ? ` from ${inlineCode(file.previousPath)}` : "";
  const size = file.binary ? "binary" : `+${file.additions} −${file.deletions}`;
  return `- ${inlineCode(file.path)} (${file.kind}${from}, ${size})`;
}

const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1) || "./";

/** One line per directory: how many files, of which kinds, and the lines they change. */
function directoryList(list: readonly ChangeFile[]): string {
  const dirs = new Map<
    string,
    { files: number; kinds: Map<string, number>; add: number; del: number }
  >();
  for (const file of list) {
    const dir = directoryOf(file.path);
    const entry = dirs.get(dir) ?? { files: 0, kinds: new Map(), add: 0, del: 0 };
    entry.files += 1;
    entry.kinds.set(file.kind, (entry.kinds.get(file.kind) ?? 0) + 1);
    entry.add += file.additions;
    entry.del += file.deletions;
    dirs.set(dir, entry);
  }
  return [...dirs]
    .map(([dir, entry]) => {
      const kinds = [...entry.kinds].map(([kind, count]) => `${count} ${kind}`).join(", ");
      return `- ${inlineCode(dir)}: ${entry.files} files (${kinds}), +${entry.add} −${entry.del}`;
    })
    .join("\n");
}

/** Every file with its change; a big change by directory, which the write tool also accepts. */
function fileList(list: readonly ChangeFile[]): string {
  if (list.length > LIST_BY_DIRECTORY)
    return [
      `${list.length} files, by directory. You can place a directory without listing its files; list one only if you need a file from it by name.`,
      "",
      directoryList(list),
    ].join("\n");
  const shown = list.slice(0, PROMPT_FILES).map(fileLine);
  const more = list.length - shown.length;
  return more > 0 ? `${shown.join("\n")}\n- …and ${more} more files` : shown.join("\n");
}

/**
 * One complete diff command: the base is named, or resolved inside the
 * command, so the run spends no turn finding it.
 */
export function guideDiff(revision: ReviewRevision): string {
  const head = revision.head;
  if (!revision.base.startsWith("branch:")) return `git diff ${revision.base}...${head}`;
  const name = revision.base.slice("branch:".length);
  if (name) return `git diff ${quote(`origin/${name}`)}...${head}`;
  return `git diff "$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)"...${head}`;
}

/** Where the run reads the change: its checkout, or the pull request fetched into a new worktree. */
function whereText(
  revision: ReviewRevision,
  placement: { path: string; hostName: string } | null,
  pr: { number: number; url: string; baseRef: string } | null,
): string {
  if (placement) {
    return [
      `- Checkout: ${inlineCode(placement.path)} on ${placement.hostName}`,
      `- Head: \`${revision.head}\``,
      "",
      "Run git in the checkout. This checkout is someone's working copy and may hold their other work; read only this diff:",
      "",
      fenced(guideDiff(revision)),
      "",
      `Read a file as the branch has it with \`git show ${revision.head}:<path>\`.`,
    ].join("\n");
  }
  if (!pr) return `- Head: \`${revision.head}\``;
  return [
    `- Pull request: #${pr.number}, ${pr.url}`,
    `- Head: \`${revision.head}\``,
    "",
    "Fetch it in this worktree and read this diff:",
    "",
    fenced(
      [
        `git fetch origin 'pull/${pr.number}/head' ${quote(pr.baseRef)}`,
        `git diff ${quote(`origin/${pr.baseRef}`)}...${revision.head}`,
      ].join("\n"),
    ),
  ].join("\n");
}

// ── The write tool ─────────────────────────────────────────────────────

const parameters = z.strictObject({
  summary: z
    .string()
    .max(1200)
    .describe(
      "Two or three sentences on the whole change: groups, where the risk is, what to skim.",
    ),
  groups: z
    .array(
      z.strictObject({
        title: z.string().min(1).max(120).describe("A few words."),
        intro: z
          .string()
          .max(1200)
          .describe("One to three sentences: what the group does, what to read first."),
        files: z
          .array(
            z.strictObject({
              path: z
                .string()
                .min(1)
                .describe(
                  "A file path from the change, or a directory ending in `/` for all its files you do not place elsewhere.",
                ),
              note: z
                .string()
                .max(300)
                .optional()
                .describe("One line, only when it adds to the path."),
            }),
          )
          .min(1),
      }),
    )
    .min(1)
    .max(40),
});

export function writeGuideEnabled(session: PluginAgentConfigurationContext): boolean {
  const { kind, changeKey } = session.pluginMetadata;
  return kind === "guide" && typeof changeKey === "string";
}

const slug = (title: string, index: number) =>
  `${index + 1}-${title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "")
    .slice(0, 40)}`;

type WrittenGroup = z.output<typeof parameters>["groups"][number];

/**
 * Directory entries (`src/mod00/`) replaced by the change's files under
 * them, in path order. A file named on its own stays where it is named; one
 * no group names is left to the page's "Not in the guide" group.
 */
export function expandDirectories(
  groups: readonly WrittenGroup[],
  paths: readonly string[],
): { placed: WrittenGroup[]; unknown: string[] } {
  const known = new Set(paths);
  const named = new Set(
    groups.flatMap((group) =>
      group.files.flatMap((file) => (known.has(file.path) ? [file.path] : [])),
    ),
  );
  const taken = new Set<string>();
  const unknown: string[] = [];
  const placed = groups.map((group) => ({
    ...group,
    files: group.files.flatMap((file) => {
      if (known.has(file.path)) {
        if (taken.has(file.path)) return [];
        taken.add(file.path);
        return [file];
      }
      if (!file.path.endsWith("/")) {
        unknown.push(file.path);
        return [];
      }
      const inDir = (path: string) =>
        file.path === "./" ? !path.includes("/") : path.startsWith(file.path);
      const under = paths
        .filter((path) => inDir(path) && !named.has(path) && !taken.has(path))
        .toSorted();
      if (under.length === 0 && !paths.some(inDir)) unknown.push(file.path);
      for (const path of under) taken.add(path);
      return under.map((path) => ({ path }));
    }),
  }));
  return { placed, unknown };
}

// ── Runs ───────────────────────────────────────────────────────────────

/**
 * Which waiting runs start from a checkout read made just before their
 * claim, rather than reading the checkout again. A run may reuse the read
 * only in the first pass of the pump that begins after its claim, of the
 * checkout the read was of, with no start before it in that pass but runs
 * from the same read: a run that waits behind other work, or for a slot,
 * reads again.
 */
function readReuse() {
  const marks = new Map<ChangeKey, CheckoutRead>();
  /** The read this pass's starts so far came from: undefined before any, null once one did not. */
  let passRead: symbol | null | undefined;
  return {
    claimed(key: ChangeKey, read: CheckoutRead): void {
      marks.set(key, read);
    },
    begin(): void {
      passRead = undefined;
    },
    /**
     * Every run claimed before the pass that it did not start, or claimed
     * while it ran, waits: it reads its checkout when it starts.
     */
    end(): void {
      marks.clear();
    },
    /** The run starts now, reading `at`: whether it starts from its claim's read. */
    starts(key: ChangeKey, at: { hostId: string; path: string } | null): boolean {
      const mark = marks.get(key);
      const reused =
        mark !== undefined &&
        (passRead === undefined || passRead === mark.batch) &&
        at?.hostId === mark.hostId &&
        at.path === mark.path;
      passRead = reused ? mark.batch : null;
      return reused;
    },
  };
}

/** A Change with no run yet: no row, or an empty one an earlier version left. */
const neverRan = (row: GuideRow | null): boolean =>
  row === null || (row.state === "none" && row.revision === null);

/** A run's phase: waiting for a slot or writing once its thread runs; else its state. */
const phaseOf = (row: GuideRow): GuidePhase => {
  if (row.state !== "running") return row.state;
  return row.threadId ? "writing" : "waiting";
};

/** The head bb last read for the Change, or null before it has one. */
const headIn = (detail: ChangeDetail): string | null =>
  detail.state === "change" ? (detail.revision?.head ?? null) : null;

/**
 * Why a path Change has no guide of its own: its checkout is not read yet,
 * no thread works there, or the listed Change has it.
 */
const whyNone = (runs: RunsAt): string | null => {
  switch (runs.kind) {
    case "here":
      return null;
    case "unread":
      return runs.detail;
    case "no-thread":
      return noThreadIn(runs.placement.path);
    case "listed":
      return reviewedByThreadIn(runs.placement.path);
  }
};

/** A stopped thread's last message; null when it has none or bb cannot say. */
const lastMessage = (
  bb: BbPluginApi,
  threadId: string,
  signal: AbortSignal,
): Promise<string | null> =>
  bb.sdk.threads.output({ threadId, signal }).then(
    (answer) => answer.output,
    () => null,
  );

export function createGuides(deps: {
  bb: BbPluginApi;
  store: Store;
  detail: (key: ChangeKey) => ChangeDetail;
  /**
   * Reads the Change's sources now, so the run is given its current head;
   * with `checkout: false`, only its pull request.
   */
  refresh: (key: ChangeKey, options?: { checkout?: boolean }) => Effect.Effect<void>;
  files: (key: ChangeKey, revision: ReviewRevision) => Effect.Effect<FilesResult>;
  invalidate: (tags: readonly string[]) => void;
  fork: (work: Effect.Effect<void>) => void;
  now: () => number;
  model: () => Promise<GuideModel>;
  worktreeHost: WorktreeHost;
  /**
   * Where the Change's guide runs. A branch named by its checkout's path
   * that no thread works in claims none and says why (see `changeHome`); one
   * a thread works in claims the listed Change's, the branch's one review.
   */
  runsAt: (key: ChangeKey) => RunsAt;
  /** The checkout `refresh` reads for the Change, or null when it reads none. */
  checkoutOf: (key: ChangeKey) => { hostId: string; path: string } | null;
}) {
  const { bb, store } = deps;
  /** Threads this server saw running since it started; any other is asked about once. */
  const alive = new Set<string>();
  const asking = new Set<string>();
  const reuse = readReuse();
  /** Runs left on a path Change whose checkout is being read before they hand over. */
  const reading = new Set<ChangeKey>();
  /** Those reads in flight on each host, at most GUIDE_RECOVERY_READS. */
  const recovering = new Map<string, number>();

  const changed = (key: ChangeKey) => deps.invalidate([guideTag(key)]);

  /**
   * The run cannot start or ended without writing: failed, keeping any
   * earlier guide on show. It starts nothing itself: a head that landed
   * meanwhile waits for Try again or the page's next open.
   */
  const fail = (key: ChangeKey, row: GuideRow, problem: Problem) => {
    store.putGuide(key, { ...row, state: "failed", problem });
    changed(key);
  };

  /** The spawn: the thread's id, or why no run can start here. */
  const spawn = async (
    key: ChangeKey,
    detail: Extract<ChangeDetail, { state: "change" }>,
    revision: ReviewRevision,
    listed: readonly ChangeFile[],
  ): Promise<{ threadId: string } | { problem: Problem }> => {
    const home = await changeHome(bb, store, key, revision, deps.worktreeHost);
    if (typeof home === "string") return { problem: guideProblem({ kind: "moved", detail: home }) };
    const pr = store.forge(key).read?.value ?? null;
    const open = pr && pr.state === "open" ? pr : null;
    if (!home.placement && !open)
      return { problem: unavailable("This Change has no checkout or open pull request to read.") };
    const parsed = parseChangeKey(key);
    const model = await deps.model();
    const thread = await bb.sdk.threads.spawn({
      projectId: home.projectId,
      environment: home.environment,
      visibility: "hidden",
      title: `Guide ${detail.row.number ? `#${detail.row.number}` : detail.row.branch}`,
      pluginMetadata: { kind: "guide", changeKey: key, revision: revision.head },
      ...model,
      prompt: files.read("guide-run", {
        change: inlineCode(detail.row.branch),
        repoName: inlineCode(
          parsed?.kind === "gh" ? `${parsed.repo.owner}/${parsed.repo.name}` : detail.row.repo,
        ),
        where: whereText(
          revision,
          home.placement,
          open ? { number: open.number, url: open.url, baseRef: open.baseRef } : null,
        ),
        files: fileList(listed),
      }),
    });
    return { threadId: thread.id };
  };

  /**
   * A run an earlier version left waiting on a path Change: the listed
   * Change's starts instead, or the row fails saying why none can. It holds
   * no slot, and a checkout not read this lifetime, or missing at the last
   * read, is read off the pump, so a hung host holds up no other run.
   */
  const handOver = (key: ChangeKey, row: GuideRow, runs: RunsAt) => {
    // With `read`, the checkout was just read, and the listed Change's start may reuse that read.
    const settle = (now: RunsAt, read?: CheckoutRead) => {
      // A read that newly lists the checkout makes this the Change's own run: the pump starts it.
      if (now.kind === "here") return;
      if (now.kind === "listed") claim(now.key, false, false, read);
      fail(key, { ...row, revision: headIn(deps.detail(key)) }, unavailable(whyNone(now)!));
    };
    if (runs.kind !== "unread") return settle(runs);
    const target = parsePathChangeKey(key);
    const hostId = target?.hostId ?? key;
    const busy = recovering.get(hostId) ?? 0;
    // One read per row, a few per host: a later pass takes the rest.
    if (reading.has(key) || busy >= GUIDE_RECOVERY_READS) return;
    reading.add(key);
    recovering.set(hostId, busy + 1);
    deps.fork(
      deps.refresh(key).pipe(
        Effect.andThen(
          Effect.sync(() => {
            reading.delete(key);
            const left = (recovering.get(hostId) ?? 1) - 1;
            if (left > 0) recovering.set(hostId, left);
            else recovering.delete(hostId);
            settle(
              deps.runsAt(key),
              target ? { hostId, path: target.path, batch: Symbol(key) } : undefined,
            );
            startPump();
          }),
        ),
      ),
    );
  };

  /**
   * Starts one waiting run: resolves the revision, lists its files, spawns
   * the hidden thread. Every way it settles records the head it tried, so
   * opening the page again retries only once the head moves. A run claimed
   * right after its checkout's read starts from that read.
   */
  const start = (key: ChangeKey, row: GuideRow) =>
    Effect.gen(function* () {
      const failAt = (problem: Problem, revision = headIn(deps.detail(key))) =>
        fail(key, { ...row, revision }, problem);
      yield* deps.refresh(key, { checkout: !reuse.starts(key, deps.checkoutOf(key)) });
      const detail = deps.detail(key);
      if (detail.state !== "change" || !detail.revision)
        return failAt(unavailable("This Change has no commits to guide yet."));
      const { revision } = detail;
      const listed = yield* deps.files(key, revision);
      if (!listed.ok) return failAt(guideProblem(listed.problem), revision.head);
      // Nothing to guide: no run, and the page shows its empty state. A new head asks again.
      // The claim that started this already cleared the run's thread, problem and files.
      if (listed.files.length === 0) {
        store.putGuide(key, { ...row, state: "none", revision: revision.head });
        return changed(key);
      }
      const started = yield* Effect.tryPromise({
        try: () => spawn(key, detail, revision, listed.files),
        catch: (error) => failedAt(message(error)),
      }).pipe(Effect.catch((problem: Problem) => Effect.succeed({ problem })));
      if ("problem" in started) return failAt(started.problem, revision.head);
      alive.add(started.threadId);
      store.putGuide(key, {
        ...row,
        threadId: started.threadId,
        revision: revision.head,
        problem: null,
        startedAt: deps.now(),
        files: listed.files.map((file) => ({ path: file.path, blob: file.blob ?? null })),
      });
      changed(key);
    });

  /** Starts waiting runs while fewer than `MAX_RUNS` run, oldest first. */
  const pumpOnce = Effect.gen(function* () {
    reuse.begin();
    const rows = store.runningGuides();
    let active = rows.filter((each) => each.row.threadId !== null).length;
    for (const { key, row } of rows) {
      if (row.threadId !== null) continue;
      const runs = deps.runsAt(key);
      if (runs.kind !== "here") {
        handOver(key, row, runs);
        continue;
      }
      if (active >= MAX_RUNS) continue;
      yield* start(key, row).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            fail(key, { ...row, revision: headIn(deps.detail(key)) }, failedAt(String(cause))),
          ),
        ),
      );
      // A run that could not start holds no slot.
      if (store.guide(key)?.threadId) active += 1;
    }
  }).pipe(Effect.ensuring(Effect.sync(reuse.end)));

  // One pump at a time; a claim or a freed slot during a pass runs one more pass after it.
  let pumping = false;
  let again = false;
  /** Claims from one read are made before the pump starts, so they share its next pass. */
  let batching = false;
  const startPump = () => {
    again = true;
    if (pumping || batching) return;
    pumping = true;
    deps.fork(
      Effect.whileLoop({
        while: () => again,
        body: () => {
          again = false;
          return Effect.ignore(pumpOnce);
        },
        step: () => {},
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pumping = false;
          }),
        ),
      ),
    );
  };

  /**
   * A run's thread stopped: without a guide, the run failed with what it
   * said; either way a slot is free. With no `end`, as after a restart or on
   * archive, the thread's last message is read first.
   */
  const threadEnded = (threadId: string, end?: RunEnd) => {
    alive.delete(threadId);
    const found = store.guideByThread(threadId);
    if (!found) return;
    if (found.row.state !== "running") return startPump();
    if (end) {
      fail(found.key, found.row, endedProblem(end));
      return startPump();
    }
    deps.fork(
      // A hung read must not leave the row running, where Try again does nothing.
      // One deadline: the timeout interrupts the read, which aborts its call.
      Effect.promise((signal) => lastMessage(bb, threadId, signal)).pipe(
        Effect.timeoutOption(OUTPUT_DEADLINE_MS),
        Effect.map(Option.getOrNull),
        Effect.flatMap((said) =>
          Effect.sync(() => {
            // A write or a rewrite while the output was read wins.
            const now = store.guideByThread(threadId);
            if (now?.row.state === "running") fail(now.key, now.row, endedProblem({ said }));
            startPump();
          }),
        ),
      ),
    );
  };

  /** After a restart, a running row's thread is asked about once; one that stopped fails. */
  const confirm = (row: GuideRow) => {
    const threadId = row.threadId;
    if (row.state !== "running" || !threadId || alive.has(threadId) || asking.has(threadId)) return;
    asking.add(threadId);
    deps.fork(
      Effect.promise(() =>
        bb.sdk.threads.get({ threadId }).then(
          (thread) => RUNNING.has(thread.status),
          () => false,
        ),
      ).pipe(
        Effect.flatMap((running) =>
          Effect.sync(() => {
            // A stopped run stays asked about while its last message is read; its row then fails.
            if (!running) return threadEnded(threadId);
            asking.delete(threadId);
            alive.add(threadId);
          }),
        ),
      ),
    );
  };

  const view = (key: ChangeKey): GuideView => {
    const row = store.guide(key);
    const viewed = store.viewed(key);
    if (!row) return viewed.length > 0 ? { ...EMPTY_GUIDE_VIEW, viewed } : EMPTY_GUIDE_VIEW;
    confirm(row);
    // An earlier version said "moved" for every run that ended without a guide; it never knew why.
    const problem =
      row.problem?.kind === "moved" && row.problem.detail === LEGACY_ENDED
        ? failedAt(ENDED_SILENT)
        : row.problem;
    return {
      state: row.state,
      phase: phaseOf(row),
      threadId: row.threadId,
      revision: row.revision,
      guide: row.guide,
      problem,
      viewed,
    };
  };

  /**
   * The view, or for a path Change why it has no guide of its own. A guide
   * an earlier version stored on a path Change stays hidden: the branch's
   * one guide is the listed Change's.
   */
  const shown = (key: ChangeKey, runs = deps.runsAt(key)): GuideView => {
    const why = whyNone(runs);
    if (!why) return view(key);
    const viewed = store.viewed(key);
    return { ...EMPTY_GUIDE_VIEW, viewed, problem: { kind: "unavailable", detail: why } };
  };

  /**
   * Claims a run and starts the pump; returns the view after the claim. A
   * first-only claim leaves any settled row alone: it never retries. `read`
   * is a read of a checkout just now, which the run's next pass may start from.
   */
  const claim = (
    key: ChangeKey,
    again: boolean,
    firstOnly = false,
    read?: CheckoutRead,
  ): GuideView => {
    if (firstOnly && !neverRan(store.guide(key))) return view(key);
    if (store.claimGuide(key, deps.now(), again, headIn(deps.detail(key)))) {
      if (read) reuse.claimed(key, read);
      changed(key);
      startPump();
    }
    return view(key);
  };

  /** A run for where the Change's runs start; the view of the Change asked about. */
  const claimFor = (
    key: ChangeKey,
    again: boolean,
    firstOnly = false,
    read?: CheckoutRead,
  ): GuideView => {
    const runs = deps.runsAt(key);
    if (runs.kind === "here") return claim(key, again, firstOnly, read);
    if (runs.kind === "listed") claim(runs.key, again, firstOnly, read);
    return shown(key, runs);
  };

  return {
    /** Stored state only; a run that stopped after a restart fails on this read. */
    read(keys: readonly ChangeKey[]): Record<string, GuideView> {
      return Object.fromEntries(keys.map((key) => [key, shown(key)]));
    },
    /**
     * The review page opened: the Change's one run, if it has none yet or the
     * last one failed or found no files at another head. With `firstOnly`, as
     * the server asks when a thread arrives at an open path review's checkout
     * or bb reads it, only a Change that never had a run starts one: the
     * server retries nothing, so a slow read that flips the head cannot loop.
     */
    open: (key: ChangeKey, { firstOnly = false } = {}) => claimFor(key, false, firstOnly),
    /**
     * A checkout was just read, or a thread arrived there: its open path
     * reviews' first runs, as `open` with `firstOnly`. One that starts at
     * once, from that checkout, starts from that read.
     */
    checkoutRead(keys: readonly ChangeKey[], checkout: { hostId: string; path: string }): void {
      const read = { ...checkout, batch: Symbol(checkout.path) };
      batching = true;
      try {
        for (const key of keys) claimFor(key, false, true, read);
      } finally {
        batching = false;
      }
      if (again && !pumping) startPump();
    },
    /** "Regenerate guide" and "Try again": a new run for the current head, unless one is running. */
    rewrite: (key: ChangeKey) => claimFor(key, true),
    setViewed(key: ChangeKey, path: string, blob: string, viewed: boolean): void {
      if (store.setViewed(key, path, blob, viewed)) changed(key);
    },
    threadEnded,
    /** At start: resume waiting runs and ask about running ones. */
    resume(): void {
      for (const { row } of store.runningGuides()) confirm(row);
      startPump();
    },
    /** The write tool's work: validated against the run's file list, bound to its revision. */
    write(threadId: string, input: z.output<typeof parameters>): string {
      const found = store.guideByThread(threadId);
      if (!found || !found.row.files || !found.row.revision)
        throw new Error(
          "This thread is not a Source Control guide run, so there is nowhere to write a guide.",
        );
      const { key, row } = found;
      const blobs = new Map(row.files!.map((file) => [file.path, file.blob]));
      const groups = expandDirectories(input.groups, [...blobs.keys()]);
      if (groups.unknown.length > 0) {
        const { unknown } = groups;
        throw new Error(
          `These paths are not in the change: ${unknown.slice(0, 20).join(", ")}${unknown.length > 20 ? ` and ${unknown.length - 20} more` : ""}. Use paths from the file list exactly as given, or a directory of them ending in \`/\`.`,
        );
      }
      const guide: Guide = {
        changeKey: key,
        revision: row.revision!,
        summary: input.summary.trim() || null,
        groups: groups.placed.flatMap((group, index) =>
          group.files.length === 0
            ? []
            : [
                {
                  id: slug(group.title, index),
                  title: group.title.trim(),
                  intro: group.intro.trim(),
                  files: group.files.map((file) => ({
                    path: file.path,
                    blob: blobs.get(file.path) ?? null,
                    note: file.note?.trim() || null,
                  })),
                },
              ],
        ),
      };
      store.putGuide(key, { ...row, state: "done", guide, problem: null });
      changed(key);
      startPump();
      const count = guide.groups.reduce((sum, group) => sum + group.files.length, 0);
      return `Saved the guide: ${guide.groups.length} groups, ${count} of ${blobs.size} files.`;
    },
  };
}

export type Guides = ReturnType<typeof createGuides>;

export function writeGuideTool(guides: Guides) {
  return {
    name: WRITE_GUIDE,
    ...files.tool(WRITE_GUIDE),
    presentation: {
      label: { pending: "Writing the reading guide", completed: "Wrote the reading guide" },
    },
    parameters,
    async execute(input: z.output<typeof parameters>, { threadId }: PluginAgentToolContext) {
      return guides.write(threadId, input);
    },
  };
}
