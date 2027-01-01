/** RPCs over what waits on the user: asks, notes, ship reviews and the banner's other rows. */
import { Effect } from "effect";
import { dismissAsk, finishSteps, moveSteps, resolveAsk } from "../asks.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { continueCrew } from "../crew.ts";
import { attempt, call } from "../effects.ts";
import { recordImageResult } from "../item-images.ts";
import { askToReopen } from "../links.ts";
import { dismissNote, noteItems, seeNotes } from "../notes.ts";
import { refusal } from "../output.ts";
import { askItems, deferItem, dismissRow } from "../queue.ts";
import { shipReady } from "../ship-ready.ts";
import { tasksFor } from "../tasks-client.ts";
import { asUser, liveCaptain, type Handlers } from "./handlers.ts";

export function askHandlers(deps: CommandDeps) {
  const taskLink = (
    captainId: string,
    item: { task: string | null; issueId?: string | undefined },
    stored?: string | null,
  ) => (item.task && item.issueId ? deps.tasks.issueUrl(captainId, item.issueId, stored) : null);
  const ownedAsk = (captainId: string, askId: string) => {
    const ask = deps.store.ask(askId);
    return ask?.captainId === captainId ? ask : null;
  };
  const dismiss = Effect.fnUntraced(function* (
    captainId: string,
    key: string,
    threadId: string | undefined,
  ): Effect.fn.Return<{ dismissedAt: number }, Error> {
    if (key.startsWith("note:")) {
      const noteId = key.slice("note:".length);
      const { note } = yield* attempt(() => dismissNote(deps, captainId, noteId, "user"));
      return { dismissedAt: note.dismissedAt ?? deps.now() };
    }
    yield* attempt(() => liveCaptain(deps, captainId));
    if (!key.startsWith("ask:")) {
      yield* dismissRow(deps, captainId, key, threadId);
      return { dismissedAt: deps.now() };
    }
    const ask = ownedAsk(captainId, key.slice("ask:".length));
    if (ask === null) return yield* refusal(`no ${key} on ${captainId}`, "reload the banner");
    const { ask: dismissed, warning } = yield* dismissAsk(deps, ask.id);
    // The Dismiss holds; the background check retries the wake.
    if (warning !== null) deps.bb.log.warn(`${ask.id} dismissal: ${warning}`);
    return { dismissedAt: dismissed.dismissedAt ?? deps.now() };
  });
  return {
    itemImageResult: (input, { experimental_caller: caller }) =>
      asUser(caller, "Only the user can record how an image loaded", () => {
        liveCaptain(deps, input.captainId);
        const { captainId, id } = input;
        return Effect.as(
          call(() => recordImageResult(deps, captainId, id, input.loaded ? null : input.reason)),
          null,
        );
      }),
    asks: ({ captainId }) => ({
      items: askItems(deps, captainId).map((item) => {
        if (item.kind !== "ask") return item;
        const taskUrl = taskLink(captainId, item, item.ship?.taskUrl);
        return Object.assign(item, { taskUrl }, item.ship && { ship: { ...item.ship, taskUrl } });
      }),
    }),
    notes: ({ captainId }) => ({
      items: noteItems(deps, captainId, deps.store.captain(captainId)?.homeProjectId ?? null).map(
        (item) => Object.assign(item, { taskUrl: taskLink(captainId, item) }),
      ),
    }),
    continueCrew: ({ threadId }, { experimental_caller: caller }) =>
      asUser(
        caller,
        "only the user can continue crew they stopped",
        () => continueCrew(deps, threadId),
        "use Continue in that thread",
      ),
    reopenBrowser: (input, { experimental_caller: caller }) =>
      asUser(caller, "only the user can ask crew to reopen a browser", () =>
        askToReopen(deps, input.captainId, input.threadId, input.sessionId),
      ),
    seeNote: ({ captainId, noteIds }, { experimental_caller: caller }) =>
      asUser(caller, "only the user can see a note", () => ({
        seen: seeNotes(deps, captainId, noteIds),
      })),
    dismiss: ({ captainId, key, threadId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user can dismiss a banner item", () =>
        dismiss(captainId, key, threadId),
      ),
    resolveAsk: ({ askId, answer, feedback }, { experimental_caller: caller }) =>
      asUser(
        caller,
        "only the user answers an ask",
        () =>
          Effect.map(
            resolveAsk(deps, askId, answer ?? null, null, feedback ?? null),
            ({ state, notes: warnings }) => ({ state, warnings }),
          ),
        "answer it in the banner",
      ),
    shipReady: ({ captainId, askIds, seen }, { experimental_caller: caller }) =>
      asUser(
        caller,
        "only the user ships a change",
        () =>
          Effect.map(shipReady(deps, liveCaptain(deps, captainId), askIds, seen), (results) => ({
            results,
          })),
        "ship it in the banner",
      ),
    moveSteps: ({ askId, at, mark }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", () => ({
        progress: moveSteps(deps, askId, { at, mark }),
      })),
    finishSteps: ({ askId }, { experimental_caller: caller }) =>
      asUser(caller, "only the user walks a steps ask", () =>
        Effect.map(finishSteps(deps, askId), ({ state, notes: warnings }) => ({
          state,
          warnings,
        })),
      ),
    defer: ({ captainId, key, action, until }) => {
      liveCaptain(deps, captainId);
      return deferItem(deps, captainId, key, action, until);
    },
    shipReview: ({ captainId, askId }) => {
      const captain = liveCaptain(deps, captainId);
      const ask = ownedAsk(captainId, askId);
      if (!ask) return { summary: null, unavailableReason: `no ask ${askId} on ${captainId}` };
      return Effect.map(deps.ship.review(deps, captain, ask), (review) => {
        if (!review.summary) return review;
        const task = { task: ask.taskKey, issueId: ask.issueId ?? undefined };
        const taskUrl = taskLink(captainId, task, review.summary.taskUrl);
        return { ...review, summary: { ...review.summary, taskUrl } };
      });
    },
    shipTaskTitle: ({ captainId, askId }) => {
      liveCaptain(deps, captainId);
      const ask = ownedAsk(captainId, askId);
      const { taskKey = null, issueId = null } = ask?.kind === "ship" ? ask : {};
      if (taskKey === null) return { title: null };
      const tasks = tasksFor(deps.tasks, captainId);
      return call(() => (issueId ? tasks.getTask(issueId) : tasks.getTaskByKey(taskKey))).pipe(
        Effect.map((task) => ({ title: task?.title ?? null })),
        Effect.orElseSucceed(() => ({ title: null })),
      );
    },
  } satisfies Partial<Handlers>;
}
