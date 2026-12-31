import { experimental_PluginRpcRefusal as Refusal } from "@get-bb/plugin-sdk";
import { Context, Duration, Effect, FiberHandle, Layer, Semaphore } from "effect";
import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { CatalogChange, ChangeResult } from "../../contract/catalog.ts";
import { readOnlyRefusal } from "../../core/block.ts";
import {
  sameRule,
  withoutTarget,
  type Rule,
  type RuleChange,
  type RulesState,
} from "../../core/rules.ts";
import { isIgnoredEntryName, type SyncManifest } from "../../core/sync-paths.ts";
import { attempt, messageOf, PluginApi, type CallFailed } from "../plugin-api.ts";
import { applyCatalogChange } from "./catalog-ops.ts";
import { openSourceFolder, type SourceChanges, type SourceFolder } from "./folder.ts";

export type SourceChangeEvent = SourceChanges & {
  /** `local` is an edit made through this server; `sync` one pulled from a machine's mirror. */
  reason: "disk" | "local" | "sync";
  /** The machine a `sync` came from, which has it already. */
  originHostId?: string | undefined;
  revision: number;
  rulesRevision: number;
};

/** What the folder says, from memory, plus `skillFiles` and `readFile`, which only read it. */
type SourceReads = Pick<
  SourceFolder,
  | "blocked"
  | "conflicts"
  | "docs"
  | "lastWalk"
  | "listing"
  | "manifest"
  | "pluginDir"
  | "publishable"
  | "readFile"
  | "rulesState"
  | "skill"
  | "skillFiles"
  | "skills"
  | "sourceDir"
  | "tmpDir"
>;

const WATCH_DEBOUNCE = "150 millis";
/** The longest a clean watch is trusted for, in case the system dropped an event. */
const TRUST_WATCH_FOR = Duration.toMillis("1 minute");
/** Lets an edit made just before a read reach the watch first. */
const WATCH_LAG = "2 millis";

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const folder = openSourceFolder({
    pluginDir: join(bb.server.experimental_dataDir, "plugins", bb.pluginId),
    log: bb.log,
  });
  const listeners = new Set<(event: SourceChangeEvent) => void>();
  const disk = yield* Semaphore.make(1);

  /**
   * Runs disk work alone. Interrupting it gives up the wait; work under way
   * finishes, so an edit is never left half written.
   */
  const alone = <A>(work: () => Promise<A>): Effect.Effect<A, CallFailed> =>
    disk.withPermit(Effect.uninterruptible(attempt(work)));

  // Everything named `…Now` expects `alone` around it.

  function announce(event: Omit<SourceChangeEvent, "revision" | "rulesRevision">): void {
    const { revision, rulesRevision } = folder;
    for (const listener of listeners) {
      try {
        listener({ ...event, revision, rulesRevision });
      } catch (error) {
        bb.log.warn(`source change listener failed: ${messageOf(error)}`);
      }
    }
  }

  let watcher: FSWatcher | null = null;
  /** Whether the disk may hold edits `folder` has not read. Counts only while `watcher` runs. */
  let dirty = true;
  let readAt = 0;

  const reading = async <A>(read: () => Promise<A>): Promise<A> => {
    // Cleared first: an edit during the read marks it again.
    dirty = false;
    const at = Date.now();
    try {
      const result = await read();
      readAt = at;
      return result;
    } catch (error) {
      dirty = true;
      throw error;
    }
  };

  async function reloadNow(reason: "disk" | "sync", originHostId?: string): Promise<void> {
    const changes = await reading(() => folder.reload());
    if (changes.catalogChanged || changes.rulesChanged || changes.manifestChanged)
      announce({ reason, originHostId, ...changes });
  }

  /** Reads an edit made here back in, and tells everyone about `touched` even if it reads the same. */
  async function commitNow(touched: { catalog?: boolean; rules?: boolean }): Promise<void> {
    const changes = await reading(() => folder.reload());
    announce({
      reason: "local",
      catalogChanged: changes.catalogChanged || touched.catalog === true,
      rulesChanged: changes.rulesChanged || touched.rules === true,
      manifestChanged: true,
    });
  }

  function assertWritable(): void {
    const blocked = folder.blocked();
    if (blocked !== null) throw new Refusal(readOnlyRefusal(blocked));
  }

  /** Runs an edit on what the disk holds now, so one made elsewhere shows as a conflict. */
  const edit = <A>(change: () => Promise<A>): Effect.Effect<A, CallFailed> =>
    alone(async () => {
      assertWritable();
      await reloadNow("disk");
      return change();
    });

  /** Whether the watch runs and has seen no edit since the last read. */
  const isDiskClean = () =>
    watcher !== null &&
    !dirty &&
    !folder.lastWalk().truncated &&
    Date.now() - readAt < TRUST_WATCH_FOR;

  // Asked in turn: the read a caller waited for often leaves nothing for it to do.
  const reloadIfChanged = alone(async () => {
    if (!isDiskClean()) await reloadNow("disk");
  });

  const debounced = yield* FiberHandle.make<void, never>();
  const debounce = yield* FiberHandle.runtime(debounced)<never>();
  const reloadSoon = Effect.sleep(WATCH_DEBOUNCE).pipe(
    Effect.andThen(reloadIfChanged),
    Effect.catch((error) => Effect.logWarning(`source watch reload failed: ${messageOf(error)}`)),
  );

  function startWatch(): void {
    try {
      watcher = watch(folder.sourceDir, { recursive: true }, (_event, name) => {
        if (typeof name === "string" && name.split(/[\\/]/).some(isIgnoredEntryName)) return;
        dirty = true;
        debounce(reloadSoon);
      });
      watcher.on("error", (error) => {
        // Node ends a watch that fails, so nothing counts as clean from here on.
        watcher = null;
        bb.log.warn(`source watcher error: ${error.message}`);
      });
    } catch (error) {
      bb.log.warn(`could not start source folder watch: ${messageOf(error)}`);
    }
  }

  const unwatch = Effect.suspend(() => {
    watcher?.close();
    watcher = null;
    listeners.clear();
    return FiberHandle.clear(debounced);
  });
  yield* Effect.addFinalizer(() => unwatch);

  const reload = alone(() => reloadNow("disk"));
  const source: SourceReads = folder;

  return {
    source,

    /**
     * Loads the folder and starts watching it. When its guard finds a problem,
     * it loads a read-only copy instead: agents keep their rules, and nothing
     * is written, published or synced until the plugin reloads.
     */
    load: alone(async () => {
      await folder.prepare();
      // Watched before it is read, so no edit falls between the two.
      if (folder.blocked() === null) startWatch();
      await reading(() => folder.boot());
    }),

    /** Reads what changed on disk, for a caller that may have just edited it. */
    reload,

    /** Reads what changed on disk unless the watch says nothing did. */
    refresh: Effect.andThen(Effect.sleep(WATCH_LAG), reloadIfChanged),

    /** `listener` runs while the store is busy: start other work from it, and do not wait on it. */
    onChange: (listener: (event: SourceChangeEvent) => void) => void listeners.add(listener),

    /** Stops watching and telling listeners. Edits still work. */
    unwatch,

    /** Applies an edit to a skill or doc. */
    change: (change: CatalogChange): Effect.Effect<ChangeResult, CallFailed> =>
      edit(() =>
        applyCatalogChange({ folder, commit: () => commitNow({ catalog: true }) }, change),
      ),

    addRule: (rule: Rule) =>
      edit(async () => {
        await folder.writeRules([...folder.rules(), rule]);
        await commitNow({ rules: true });
      }),

    /** Replaces every rule, unless they changed since `revision`. */
    saveRules: (
      rules: Rule[],
      revision: number,
    ): Effect.Effect<RulesState & { saved: boolean }, CallFailed> =>
      edit(async () => {
        if (revision !== folder.rulesRevision) return { ...folder.rulesState(), saved: false };
        await folder.writeRules(rules);
        await commitNow({ rules: true });
        return { ...folder.rulesState(), saved: true };
      }),

    /** Saves or deletes one rule. Another rule's edit never conflicts with it. */
    changeRule: (
      change: RuleChange,
    ): Effect.Effect<RulesState & { outcome: "saved" | "conflict" }, CallFailed> =>
      edit(async () => {
        const rules = folder.rules();
        const { id } = change.op === "save" ? change.rule : change.previous;
        const stored = rules.find((rule) => rule.id === id);
        const same =
          change.previous === null
            ? stored === undefined
            : stored !== undefined && sameRule(stored, change.previous);
        if (!same) return { ...folder.rulesState(), outcome: "conflict" };
        if (change.op === "delete") {
          await folder.trashRule(change.previous);
          await folder.writeRules(rules.filter((rule) => rule.id !== id));
        } else if (stored === undefined) await folder.writeRules([...rules, change.rule]);
        else await folder.writeRules(rules.map((rule) => (rule.id === id ? change.rule : rule)));
        await commitNow({ rules: true, catalog: change.op === "delete" });
        return { ...folder.rulesState(), outcome: "saved" };
      }),

    /**
     * Takes a removed machine or project out of every rule. A rule that named only that target
     * moves to Recently deleted with `reason`. Returns the names of the rules it deleted.
     */
    removeTarget: (
      key: "hosts" | "projects",
      id: string,
      reason: string,
    ): Effect.Effect<string[], CallFailed> =>
      alone(async () => {
        if (folder.blocked() !== null) return [];
        await reloadNow("disk");
        const rules = folder.rules();
        const { kept, dropped } = withoutTarget(rules, key, id);
        if (dropped.length === 0 && kept.every((rule, i) => rule === rules[i])) return [];
        for (const rule of dropped) await folder.trashRule(rule, reason);
        await folder.writeRules(kept);
        await commitNow({ rules: true, catalog: dropped.length > 0 });
        return dropped.map((rule) => rule.name || "Untitled rule");
      }),

    /**
     * Merges files pulled from `hostId`. `merge` gets what the disk holds now and says whether it
     * wrote anything. `server` is the manifest afterwards.
     */
    pull: <A extends { wrote: boolean }>(
      hostId: string,
      merge: (current: SyncManifest) => Promise<A>,
    ): Effect.Effect<{ merged: A; server: SyncManifest }, CallFailed> =>
      alone(async () => {
        const blocked = folder.blocked();
        if (blocked !== null) throw new Error(`Mirror sync blocked: ${blocked}`);
        await reloadNow("disk");
        const merged = await merge(folder.manifest());
        if (merged.wrote) await reloadNow("sync", hostId);
        return { merged, server: folder.manifest() };
      }),
  };
});

/** The one owner of the source folder: every read and write of it goes through here, in turn. */
export class SourceStore extends Context.Service<SourceStore, Effect.Success<typeof make>>()(
  "agent-instructions/server/SourceStore",
) {
  static readonly layer = Layer.effect(SourceStore, make);
}
