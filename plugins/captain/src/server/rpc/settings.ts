/** RPCs over Captain's own records: the ladders, hidden Captains, maintenance and retries. */
import { Effect } from "effect";
import { crewTag, HIDDEN_CAPTAINS_TAG, LADDERS_TAG } from "../../contract/rpc.ts";
import { LADDER_ROLES, type LadderRole } from "../../core/ladder.ts";
import { ROLE_SPECS } from "../../core/roles.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { linearProblem } from "../crew.ts";
import { call, toItsEnd, type Work } from "../effects.ts";
import { DEFAULT_LADDERS, roleLadder } from "../ladder.ts";
import { maintenanceStatus, recordRecovery } from "../maintenance.ts";
import { NOTICE } from "../store.ts";
import { asUser, liveCaptain, type Handlers } from "./handlers.ts";

export function settingsHandlers(deps: CommandDeps) {
  const { bb, store } = deps;
  const ladderOf = (role: LadderRole) => ({
    role,
    label: ROLE_SPECS[role].label,
    ...roleLadder(store, role),
    defaults: [...DEFAULT_LADDERS[role]],
  });
  return {
    retryObligation: ({ captainId, obligationKind: kind, obligationId: id }): Work<boolean> => {
      liveCaptain(deps, captainId);
      const key = NOTICE.obligationHealth(kind, id);
      if (store.noticeSentAt(key) === null || store.noticeDismissed(key))
        return Effect.succeed(false);
      const text = store.claimRetry(captainId, kind, id, deps.now());
      if (!text) return Effect.succeed(false);
      return call(() =>
        bb.sdk.threads.send({
          threadId: captainId,
          mode: "queue-if-active",
          input: [{ type: "text", text, mentions: [] }],
        }),
      ).pipe(
        Effect.map(() => {
          store.confirmRetry(captainId, kind, id, deps.now());
          return true;
        }),
        Effect.ensuring(Effect.sync(() => bb.rpc.experimental_invalidate([crewTag(captainId)]))),
        toItsEnd,
      );
    },
    linearProblem: () => linearProblem(deps.client),
    ladders: () => ({
      affectedCaptains: store.liveCaptains().map(({ threadId, name }) => ({ threadId, name })),
      roles: LADDER_ROLES.map(ladderOf),
    }),
    setLadder: ({ role, rungs }) => {
      store.setLadderJson(role, rungs === null ? null : JSON.stringify(rungs), deps.now());
      bb.rpc.experimental_invalidate([LADDERS_TAG]);
      return ladderOf(role);
    },
    maintenanceStatus: () => maintenanceStatus(deps),
    answerMaintenance: (input, { experimental_caller: caller }) =>
      asUser(caller, "Operator only", () => recordRecovery(deps, input, "operator (banner)")),
    captains: () => ({
      ...(store.maintenance().enabled ? { maintenance: true } : {}),
      ids: store.liveCaptainIdentities().map((captain) => captain.threadId),
    }),
    hiddenCaptains: () => ({ ids: store.hiddenCaptainIds() }),
    setHidden: ({ captainId, hidden }) => {
      liveCaptain(deps, captainId);
      store.setCaptainHidden(captainId, hidden ? deps.now() : null);
      bb.rpc.experimental_invalidate([HIDDEN_CAPTAINS_TAG]);
      return { hidden };
    },
    homeProjects: () => ({
      projectIds: [...new Set(store.liveCaptainIdentities().map((each) => each.homeProjectId))],
    }),
  } satisfies Partial<Handlers>;
}
