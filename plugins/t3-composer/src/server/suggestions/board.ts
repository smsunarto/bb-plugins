/**
 * What the composer suggests next in each thread, and which thread is worth asking about. Plain
 * synchronous state: bb's thread events and the composer's reads change it, and the worker in
 * `suggestions.ts` takes one run at a time from it.
 */
import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { Deferred, Effect } from "effect";
import type { PromptSuggestion } from "../../contract/prompt-suggestion";
import {
  DEFAULT_MAX_ASSISTANT_CHARS,
  isFromAnotherPlugin,
  type PromptSuggestionTranscript,
  truncateHeadTail,
} from "./transcript";

export type ThreadSummary = PluginThreadEventPayloads["thread.idle"]["thread"];

const MAX_WAITING = 2;
/** An interrupted run says nothing about the turn, so the turn gets one more. */
const MAX_INTERRUPTED_RUNS = 1;

export interface SuggestionBoardOptions {
  readonly enabled: boolean;
  /** How many threads to remember suggestions for. */
  readonly maxThreads: number;
  /** A composer that asked longer ago than this has probably gone. */
  readonly freshnessMs: number;
  readonly now: () => number;
  /** Has composers on this thread, or on every thread, read again. */
  readonly invalidate: (threadId: string | null) => void;
  /** A thread is waiting for `next`. */
  readonly wake: () => void;
}

/** What the rest of the server tells and asks. */
export interface ThreadSuggestions {
  /** What to suggest in a thread a composer is open on. With none yet, its tag is invalidated later. */
  read(threadId: string): PromptSuggestion | null;
  setEnabled(enabled: boolean): void;
  threadIdle(thread: ThreadSummary, lastAssistantText: string | null): void;
  threadActive(threadId: string): void;
  threadFailed(threadId: string): void;
  /** The thread's next message is decided. */
  messageQueued(threadId: string): void;
  /** The thread was archived or deleted. */
  threadGone(threadId: string): void;
}

/** One question about one thread. Completing `stopped` ends it, and whatever it says is dropped. */
export interface SuggestionRun {
  readonly threadId: string;
  readonly stopped: Deferred.Deferred<void>;
  /** The turn Claude is asked about, once the run got that far. */
  turnKey: string | null;
}

/** A map that keeps only the `limit` entries set last. */
class RecentMap<K, V> extends Map<K, V> {
  constructor(private readonly limit: number) {
    super();
  }
  override set(key: K, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > this.limit) this.delete(this.keys().next().value!);
    return this;
  }
}

export function isEligiblePromptSuggestionThread(thread: ThreadSummary): boolean {
  return (
    thread.status === "idle" &&
    thread.parentThreadId === null &&
    !isFromAnotherPlugin(thread.originPluginId) &&
    thread.queuedMessageCount === 0 &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.visibility === "visible"
  );
}

export class SuggestionBoard implements ThreadSuggestions {
  private enabled: boolean;
  private readonly suggestions: RecentMap<string, PromptSuggestion>;
  private readonly attemptedTurns: RecentMap<string, string>;
  private readonly interruptedRuns: RecentMap<string, { turnKey: string; count: number }>;
  private readonly replies: RecentMap<string, string>;
  /** `stale`: the thread went idle since its last run. Absent: it never had one. */
  private readonly evaluations: RecentMap<string, "current" | "stale">;
  private readonly working = new Set<string>();
  /** Newest last, and served from there: the thread on screen never waits behind skimmed ones. */
  private waiting: { threadId: string; requestedAt: number }[] = [];
  private readonly evicted = new Set<string>();
  private run: SuggestionRun | null = null;

  constructor(private readonly options: SuggestionBoardOptions) {
    this.enabled = options.enabled;
    this.suggestions = new RecentMap(options.maxThreads);
    this.attemptedTurns = new RecentMap(options.maxThreads);
    this.interruptedRuns = new RecentMap(options.maxThreads);
    this.replies = new RecentMap(options.maxThreads);
    this.evaluations = new RecentMap(options.maxThreads * 2);
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.waiting = [];
      this.evicted.clear();
      this.stop();
      this.suggestions.clear();
      this.attemptedTurns.clear();
      this.interruptedRuns.clear();
      this.replies.clear();
      this.evaluations.clear();
    }
    this.options.invalidate(null);
  }

  threadIdle(thread: ThreadSummary, lastAssistantText: string | null) {
    this.working.delete(thread.id);
    if (!this.enabled) return;
    if (!isEligiblePromptSuggestionThread(thread)) {
      this.clear(thread.id);
      return;
    }
    this.replies.delete(thread.id);
    this.rememberReply(thread.id, lastAssistantText);
    // Never ask Claude here. Only a composer that is open on the thread reads again, and that asks.
    this.evaluations.set(thread.id, "stale");
    this.options.invalidate(thread.id);
  }

  threadActive(threadId: string) {
    this.working.add(threadId);
    this.leave(threadId);
    // Its suggestion stays: compacting makes a thread active and idle again without a new turn.
    if (this.enabled) this.options.invalidate(threadId);
  }

  threadFailed(threadId: string) {
    this.working.delete(threadId);
    this.clear(threadId);
  }

  messageQueued(threadId: string) {
    this.clear(threadId);
  }

  threadGone(threadId: string) {
    this.clear(threadId);
    this.working.delete(threadId);
    this.attemptedTurns.delete(threadId);
    this.interruptedRuns.delete(threadId);
    this.replies.delete(threadId);
  }

  read(threadId: string): PromptSuggestion | null {
    if (!this.enabled || this.working.has(threadId)) return null;
    const evaluation = this.evaluations.get(threadId);
    const suggestion = evaluation === "stale" ? undefined : this.suggestions.get(threadId);
    if (!suggestion && evaluation !== "current") this.request(threadId);
    return suggestion ?? null;
  }

  // What the worker does with a run.

  /** The next thread to ask about, or null when every waiting one was served or has gone. */
  next(): SuggestionRun | null {
    this.run = null;
    if (!this.enabled) return null;
    for (let last = this.waiting.pop(); last; last = this.waiting.pop()) {
      if (this.options.now() - last.requestedAt <= this.options.freshnessMs) {
        this.run = { threadId: last.threadId, stopped: Deferred.makeUnsafe(), turnKey: null };
        return this.run;
      }
      // A composer still open on it reads again and gets a fresh place in line.
      this.options.invalidate(last.threadId);
    }
    // Only now that nothing is waiting: earlier, open composers would push each other out in a loop.
    const evicted = [...this.evicted];
    this.evicted.clear();
    for (const threadId of evicted) this.options.invalidate(threadId);
    return null;
  }

  /** The thread has no turn to suggest from. */
  nothingToSuggest({ threadId }: SuggestionRun) {
    this.evaluations.set(threadId, "current");
    this.drop(threadId);
  }

  /** Whether this turn already had its run, so what is stored for it stands. */
  alreadyAsked({ threadId }: SuggestionRun, turnKey: string): boolean {
    if (this.attemptedTurns.get(threadId) !== turnKey) return false;
    const wasStale = this.evaluations.get(threadId) === "stale";
    this.evaluations.set(threadId, "current");
    const suggestion = this.suggestions.get(threadId);
    if (suggestion && suggestion.turnKey !== turnKey) this.drop(threadId);
    else if (suggestion && wasStale) this.options.invalidate(threadId);
    return true;
  }

  reply(threadId: string): string | null {
    return this.replies.get(threadId) ?? null;
  }

  rememberReply(threadId: string, text: string | null): string | null {
    const reply = truncateHeadTail(text ?? "", DEFAULT_MAX_ASSISTANT_CHARS);
    if (reply) this.replies.set(threadId, reply);
    return reply || null;
  }

  asking(run: SuggestionRun, { turnKey }: PromptSuggestionTranscript) {
    run.turnKey = turnKey;
    if (this.suggestions.get(run.threadId)?.turnKey !== turnKey) this.drop(run.threadId);
  }

  answered({ threadId }: SuggestionRun, turnKey: string, text: string | null) {
    this.interruptedRuns.delete(threadId);
    this.attemptedTurns.set(threadId, turnKey);
    this.evaluations.set(threadId, "current");
    if (text === null) return;
    this.suggestions.set(threadId, { threadId, turnKey, text });
    this.options.invalidate(threadId);
  }

  private clear(threadId: string) {
    this.leave(threadId);
    this.evaluations.delete(threadId);
    this.drop(threadId);
  }

  private drop(threadId: string) {
    if (this.suggestions.delete(threadId)) this.options.invalidate(threadId);
  }

  private request(threadId: string) {
    if (this.run?.threadId === threadId && !Deferred.isDoneUnsafe(this.run.stopped)) return;
    this.leaveLine(threadId);
    this.waiting.push({ threadId, requestedAt: this.options.now() });
    if (this.waiting.length > MAX_WAITING) this.evicted.add(this.waiting.shift()!.threadId);
    this.options.wake();
  }

  private leaveLine(threadId: string) {
    this.waiting = this.waiting.filter((entry) => entry.threadId !== threadId);
    this.evicted.delete(threadId);
  }

  private leave(threadId: string) {
    this.leaveLine(threadId);
    if (this.run?.threadId === threadId) this.stop();
  }

  private stop() {
    const run = this.run;
    if (!run || Deferred.isDoneUnsafe(run.stopped)) return;
    const { threadId, turnKey } = run;
    if (this.enabled && turnKey !== null) {
      const before = this.interruptedRuns.get(threadId);
      const count = before?.turnKey === turnKey ? before.count + 1 : 1;
      this.interruptedRuns.set(threadId, { turnKey, count });
      if (count > MAX_INTERRUPTED_RUNS) this.attemptedTurns.set(threadId, turnKey);
    }
    // Last, because it can resume the worker right here, which then asks for the next run.
    Deferred.doneUnsafe(run.stopped, Effect.void);
  }
}
