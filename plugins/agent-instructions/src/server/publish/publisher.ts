import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PublishReport } from "../../core/publish-findings.ts";
import { settlesWithin } from "../deadline.ts";
import { type PublishSource, pluginFolder, PublishStopped, publish } from "./user-tier.ts";

/**
 * One publish chain per plugin data folder, shared by every instance of this
 * plugin in the process. bb loads a reload's new instance before it disposes
 * the old one, and imports a fresh copy of this module to do it, so the chain
 * lives on `globalThis` rather than in module scope. Keep the value a bare
 * `Map<folder, Promise>`: other versions of this plugin read the same key.
 *
 * Instances from before this chain existed are not on it, so the first reload
 * onto this version can still overlap them once; collect's ENOENT/ENOTEMPTY
 * tolerance and the next publish cover that.
 */
const PUBLISH_CHAINS = Symbol.for("bb-plugins.agent-instructions.publish-chains");
type PublishChains = Map<string, Promise<unknown>>;

function publishChains(): PublishChains {
  const scope = globalThis as { [PUBLISH_CHAINS]?: PublishChains };
  return (scope[PUBLISH_CHAINS] ??= new Map());
}

const ignore = () => undefined;

/**
 * Runs `task` after every publish already queued on `folder`, by any instance.
 * The next task waits until this one settles or `released` resolves, so a run
 * stuck past its instance's stop deadline holds up no other instance.
 * `released` cuts short only this slot's own task, never its wait for the
 * slot ahead: a stopped instance's queued slot still waits its turn.
 */
function enqueue(folder: string, task: () => Promise<void>, released: Promise<void>): void {
  const chains = publishChains();
  const tail = (chains.get(folder) ?? Promise.resolve()).then(() =>
    Promise.race([task().then(ignore, ignore), released]),
  );
  chains.set(folder, tail);
  void tail.then(() => {
    if (chains.get(folder) === tail) chains.delete(folder);
    return undefined;
  });
}

/**
 * Test seam: resolves once every publish queued so far on this data dir, by
 * any instance, has settled, or was given up on at its instance's stop deadline.
 */
export async function publishesSettled(dataDir: string, pluginId: string): Promise<void> {
  await publishChains().get(pluginFolder(dataDir, pluginId));
}

/**
 * Runs publishes one at a time, each reading the catalog as it is when it
 * starts. Runs from every instance on the same data dir share one queue, so a
 * reload's boot publish starts only after the old instance's run has ended,
 * or been given up on at the old instance's stop deadline, and its snapshot,
 * the newest, lands last.
 */
export function openPublisher(
  bb: Pick<BbPluginApi, "server" | "pluginId" | "log">,
  source: PublishSource,
) {
  const dataDir = bb.server.experimental_dataDir;
  const folder = pluginFolder(dataDir, bb.pluginId);
  const stopping = new AbortController();
  // Callers of runs still waiting for their turn, which stop rejects at once.
  const waiting = new Set<(error: Error) => void>();
  // The run in progress, if any: what it settles to, and how to fail its caller.
  let current: { settled: Promise<unknown>; abandon: (error: Error) => void } | null = null;
  let last: { at: number; report: PublishReport } | { at: number; error: string } | null = null;

  return {
    run(): Promise<PublishReport> {
      if (stopping.signal.aborted) return Promise.reject(new PublishStopped());
      return new Promise<PublishReport>((resolve, reject) => {
        // Resolved only if stop gives up on this run, to free its slot.
        let releaseSlot!: () => void;
        const slotReleased = new Promise<void>((done) => (releaseSlot = done));
        waiting.add(reject);
        enqueue(
          folder,
          async () => {
            if (!waiting.delete(reject) || stopping.signal.aborted) {
              reject(new PublishStopped());
              return;
            }
            const job = publish(dataDir, bb.pluginId, source, stopping.signal);
            const settled = job.then(ignore, ignore);
            current = {
              settled,
              abandon: (error) => {
                reject(error);
                releaseSlot();
              },
            };
            try {
              const report = await job;
              last = { at: Date.now(), report };
              resolve(report);
            } catch (error) {
              if (!(error instanceof PublishStopped))
                last = { at: Date.now(), error: (error as Error).message };
              reject(error);
            } finally {
              if (current?.settled === settled) current = null;
            }
          },
          slotReleased,
        );
      });
    },
    /** The latest finished publish since this plugin loaded. */
    last: () => last,
    /**
     * Refuses new runs and rejects the ones still waiting for their turn. The
     * run in progress stops before its next user-tier write; this waits for it
     * up to `deadlineMs`, then fails its caller, logs, and lets the next run
     * on the chain start without it.
     */
    async stop(deadlineMs: number): Promise<void> {
      stopping.abort();
      for (const reject of waiting) reject(new PublishStopped());
      waiting.clear();
      const running = current;
      if (running !== null && !(await settlesWithin(running.settled, deadlineMs))) {
        running.abandon(new PublishStopped());
        bb.log.warn(
          `publish: a run was still going ${deadlineMs} ms after the plugin began shutting down; letting it go`,
        );
      }
    },
  };
}
export type Publisher = ReturnType<typeof openPublisher>;
