import type { KeyboardEvent } from "react";
import type { QueueItem } from "../contract/queue.ts";
import { PLAN_APPROVE } from "../contract/ask-answer.ts";

export const fields = 'input,textarea,select,[contenteditable],[role="textbox"]';
export const modalOpen = (root?: HTMLElement) => {
  const owner = root?.closest('[role="dialog"]');
  return Array.from(
    document.querySelectorAll(
      'dialog[open],:is([role="dialog"],[aria-modal="true"]):not([inert],[hidden],[aria-hidden="true"]),[data-captain-lightbox]',
    ),
  ).some((node) => node !== owner);
};

export function swipeIntent(item: QueueItem, right: boolean) {
  if (!right)
    return item.kind === "note"
      ? { label: "Dismiss", type: "dismiss" as const }
      : { label: "Snooze 1h", type: "later" as const };
  if (item.kind === "note" && item.noteKind !== "blocker")
    return { label: "Dismiss", type: "dismiss" as const };
  if (item.kind === "ask" && item.answer === null && !item.steps?.length) {
    const answer =
      item.askKind === "plan"
        ? PLAN_APPROVE
        : (item.askKind === "decision" || item.askKind === "improve") && item.options.length === 2
          ? item.options[0]
          : undefined;
    if (answer)
      return {
        type: "answer" as const,
        label: answer,
        id: item.id,
        answer,
        receipt: item.askKind === "plan" ? "Approved" : `Answered “${answer}”`,
      };
  }
  return { type: "skip" as const, label: "Skip" };
}

type Run = () => void;
type Action = { direct?: unknown; disabled?: boolean | undefined; run: Run };
export function triageKey(
  event: KeyboardEvent<HTMLElement>,
  ctx: {
    actions: readonly Action[];
    undo?: Run | undefined;
    step: (delta: number) => void;
    exit: Run;
    later?: Run | undefined;
    skip?: Run | undefined;
    dismiss?: Run | undefined;
    revise?: Run | undefined;
    detail?: Run | undefined;
    collapse?: Run | undefined;
    enter?: Run | undefined;
    expand?: Run | undefined;
    open?: Run | undefined;
  },
) {
  if (!canHandle(event)) return;
  const key = event.key.toLowerCase();
  const options = ctx.actions.filter((a) => !a.direct);
  const action = /^[1-9]$/u.test(key) ? options[Number(key) - 1] : undefined;
  const keys: Record<string, Run | undefined> = {
    f: ctx.expand,
    j: () => ctx.step(1),
    arrowright: () => ctx.step(1),
    k: () => ctx.step(-1),
    arrowleft: () => ctx.step(-1),
    z: ctx.undo,
    h: ctx.later,
    l: ctx.later,
    s: ctx.skip,
    e: ctx.dismiss,
    backspace: ctx.dismiss,
    r: ctx.revise,
    " ": (event.target as Element).closest(
      "a,button,summary,[role=button],[role=link],[role=checkbox],[role=switch],[role=menuitem],[role=tab]",
    )
      ? undefined
      : ctx.detail,
    escape: ctx.collapse ?? ctx.exit,
    enter: event.target === event.currentTarget ? ctx.enter : undefined,
    o: ctx.actions.find((a) => a.direct && !a.disabled)?.run ?? ctx.open,
  };
  const run = action?.disabled ? undefined : (action?.run ?? keys[key]);
  if (!run) return;
  event.preventDefault();
  event.stopPropagation();
  run();
}

function canHandle(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  const key = event.key.toLowerCase();
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.repeat ||
    event.altKey ||
    event.shiftKey ||
    ((event.ctrlKey || event.metaKey) && key !== "z") ||
    document.activeElement !== target ||
    !event.currentTarget.contains(target) ||
    target.closest(fields) ||
    modalOpen(event.currentTarget)
  )
    return false;
  return true;
}
