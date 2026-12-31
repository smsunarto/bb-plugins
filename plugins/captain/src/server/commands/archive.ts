import { cliCommand } from "@get-bb/plugin-sdk";
import { CAPTAINS_TAG } from "../../contract/rpc.ts";
import { withCaptainLock } from "../locks.ts";
import type { Captain } from "../registry.ts";
import { moveTarget, moveThread } from "./home-move.ts";
import { discardContinuation, invalidateSwitchUi, recheckDispatch } from "./switch-model.ts";
import { actingFor } from "../caller.ts";
import { refuseWith, render, type Item } from "../output.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";
import { call } from "../effects.ts";

/** A page of crew per list call; the loop runs until a list comes back empty. */
const CREW_PAGE = 200;

export function archiveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Release the crew with notifications off, then archive the Captain",
    options: { captain: CAPTAIN_OPTION, json: JSON_OPTION },
    async run(input, ctx) {
      const json = input.options.json;
      const address = input.options.captain?.trim();
      const done = address === undefined ? null : deps.store.captain(address);
      if (done !== null && done.archivedAt !== null) {
        return render(
          [{ id: done.threadId, ok: true, state: "archived", detail: done.name }],
          json,
        );
      }
      const move = address && deps.store.modelMove(address);
      const { captain } = await actingFor(deps, ctx, {
        switching: true,
        captain: move ? (move.message === null ? move.source : move.successor) : address,
      });
      const id = captain.threadId;
      const pending = deps.store.modelMove(id);
      if (!pending) {
        deps.store.requireAvailable(id);
        return archive(deps, captain, json, null);
      }
      return deps.run(
        withCaptainLock(pending.source, () =>
          call(async () => {
            const current = deps.store.modelMove(id);
            if (current?.successor !== pending.successor || current.message !== pending.message)
              refuseWith("Captain changed during the move", "check bb captain status --all");
            if (await moveThread(deps, pending.source)) deps.store.requireAvailable(id);
            return archive(deps, captain, json, pending);
          }),
        ),
      );
    },
  });
}

type PendingMove = ReturnType<CommandDeps["store"]["modelMove"]>;

async function archive(deps: CommandDeps, captain: Captain, json: boolean, pending: PendingMove) {
  const { threadId: id } = captain;
  return deps.store.withArchive(id, async () => {
    // A partial reparent can leave live children on either side.
    const items = await releaseCrew(deps, pending?.source ?? id);
    if (pending) items.push(...(await releaseCrew(deps, pending.successor)));
    if (items.some((item) => !item.ok)) {
      items.push({
        id,
        ok: false,
        state: "refused",
        blockers: [{ reason: "some crew were not released", fix: "bb captain archive" }],
      });
      return render(items, json);
    }
    const thread = await moveThread(deps, pending?.successor ?? id);
    if (pending) {
      const { home } = moveTarget(pending.settings);
      // Drop only Captain-owned copies in the project the record won't keep.
      const other = id === pending.source ? thread?.projectId : home?.projectId;
      if (home && other) await deps.run(deps.routines.dropCopies(id, other));
      if (thread?.archivedAt === null)
        await discardContinuation(deps, pending.source, thread.id, captain.name, home);
      if (thread && id !== thread.id)
        await deps.bb.sdk.threads.updatePluginMetadata({
          threadId: thread.id,
          remove: ["captain"],
        });
    }
    if (thread?.archivedAt === null) await deps.bb.sdk.threads.archive({ threadId: thread.id });
    deps.registry.archive(id, deps.now());
    if (pending) {
      recheckDispatch(deps.bb);
      invalidateSwitchUi(deps, pending.source, pending.successor);
    } else {
      deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
    }
    items.push({ id, ok: true, state: "archived", detail: captain.name });
    return render(items, json);
  });
}

/**
 * Clear the parent of every live child, with notifications off so releasing
 * wakes no one. Releasing first keeps bb's archive from cascading to the crew.
 */
async function releaseCrew(deps: CommandDeps, captainId: string): Promise<Item[]> {
  const items: Item[] = [];
  const tried = new Set<string>();
  for (;;) {
    const crew = await deps.bb.sdk.threads.list({
      parentThreadId: captainId,
      archived: false,
      includeHidden: true,
      limit: CREW_PAGE,
    });
    const fresh = crew.filter((thread) => !tried.has(thread.id));
    if (fresh.length === 0) return items;
    for (const thread of fresh) {
      tried.add(thread.id);
      try {
        await deps.bb.sdk.threads.update({
          threadId: thread.id,
          parentThreadId: null,
          parentNotifications: "off",
        });
        items.push({ id: thread.id, ok: true, state: "released" });
      } catch (error) {
        items.push({ id: thread.id, ok: false, state: "failed", detail: (error as Error).message });
      }
    }
  }
}
