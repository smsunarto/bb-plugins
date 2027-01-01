import type { Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import type { CaretFollower } from "../editor/editor-session";
import type { TypeaheadTrigger } from "./find-active-trigger";
import {
  computeNextTriggerState,
  type ComposerMenuState,
  type DismissedTriggerRange,
} from "./trigger-sync";

/** A dismissed range the caret has not left yet, which keeps the menu shut inside it. */
export function dismissedAt(
  start: number,
  end: number,
  reopenBeforeOffset: number | null = null,
): DismissedTriggerRange {
  return { start, end, hasLeftRange: false, reopenBeforeOffset };
}

/**
 * Follows the caret of one editor and decides which menu is open at it: the `/` and `@`
 * suggestions, a plugin's popup, or none. `show` puts the answer on screen.
 */
export class TriggerTracker implements CaretFollower {
  private current: ComposerMenuState = null;
  private dismissed: DismissedTriggerRange | null = null;
  /** Whether a pill was just put in, so the caret beside it opens nothing. */
  private isApplying = false;

  constructor(
    private triggers: readonly TypeaheadTrigger[],
    private show: (menu: ComposerMenuState) => void,
  ) {}

  connect(triggers: readonly TypeaheadTrigger[], show: (menu: ComposerMenuState) => void) {
    this.triggers = triggers;
    this.show = show;
  }

  get menu(): ComposerMenuState {
    return this.current;
  }

  set(menu: ComposerMenuState) {
    this.current = menu;
    this.show(menu);
  }

  caretMoved(editor: Editor) {
    if (this.current?.kind === "plugin" && this.current.open) return;
    const { nextDismissed, nextMenu } = computeNextTriggerState(
      editor,
      this.triggers,
      this.dismissed,
      this.isApplying,
      this.current,
    );
    this.dismissed = nextDismissed;
    this.set(nextMenu);
  }

  reset() {
    this.dismissed = null;
  }

  /** The person edited the text: the dismissed range moves along, or goes with its text. */
  edited({ mapping }: Transaction) {
    this.isApplying = false;
    if (this.dismissed === null) return;
    const start = mapping.mapResult(this.dismissed.start, 1);
    this.dismissed = start.deleted
      ? null
      : { ...this.dismissed, start: start.pos, end: mapping.map(this.dismissed.end, -1) };
  }

  /** The editor lost focus. */
  left() {
    if (this.current?.kind === "suggestions") this.dismiss();
    if (this.dismissed) this.dismissed = { ...this.dismissed, hasLeftRange: true };
  }

  /** Shuts the open menu, and keeps it shut at this trigger. */
  dismiss() {
    const menu = this.current;
    if (menu?.kind === "suggestions") {
      this.dismissed = dismissedAt(menu.trigger.from, menu.trigger.to);
    }
    this.set(menu?.kind === "plugin" ? { ...menu, open: false } : null);
  }

  /** Shuts the menu of a trigger nothing matches, until the person deletes back into it. */
  dismissUnmatched() {
    const menu = this.current;
    if (menu?.kind !== "suggestions") return;
    const { from, to } = menu.trigger;
    this.dismissed = dismissedAt(from, to, to - from);
    this.set(null);
  }

  /** A pill is about to go in over `dismissed`, and the menu goes with its trigger. */
  apply(dismissed: DismissedTriggerRange | null) {
    this.dismissed = dismissed;
    this.isApplying = true;
    this.set(null);
  }

  /** The pill is in and the editor has focus again. */
  applied() {
    this.isApplying = false;
  }
}
