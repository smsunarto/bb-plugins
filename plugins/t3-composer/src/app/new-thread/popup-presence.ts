import type { ComposerDraftSnapshot, ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { FailedSend } from "../submission/useThreadLauncher";
import { HostSlot } from "../store";
import type { PopupDraft } from "./popup-draft";

export type PopupPhase = "focus" | "passive" | "closing";

/** A link the new-thread popup opens on. The opening ends with `onShown` or `onFailed`, once. */
export interface PromptLinkSeed {
  text: string;
  /** The draft the person let the link replace. The popup gives the link back over any other. */
  replaces?: ComposerDraftSnapshot;
  projectId: string | null;
  providerId?: string;
  model?: string;
  /** Aborted when nobody waits for the opening any more. A popup opened only for it closes. */
  signal: AbortSignal;
  /** The prompt is in the popup's composer. */
  onShown: () => void;
  onFailed: () => void;
  onApplied?: (applied: ComposerSelection | null, error: string | null) => void;
}

/** What to open the popup on. */
export interface PopupOpening {
  projectId?: string | null;
  /** Where focus goes back to. Otherwise the element that has it now. */
  opener?: HTMLElement | null;
  /** A keyboard command, which puts the caret in the editor on a touch screen too. */
  isCommand?: boolean;
  promptLink?: PromptLinkSeed;
  /** A failed send to reopen. */
  draft?: PopupDraft;
}

/** What `NewThreadOverlay` does for the rest of the window. */
interface PopupHost {
  /** False where the New thread page is to open instead. */
  open: (opening: PopupOpening) => boolean;
  /** Keeps a prompt that started no thread, behind a toast that reopens it in the popup. */
  keepFailed: (send: FailedSend) => void;
}

/** The New thread popup, for composers and commands outside it. */
export class PopupPresence {
  readonly host = new HostSlot<PopupHost>();
  /** Null while there is no popup. */
  #phase: PopupPhase | null = null;
  /** The page's editor that last asked for focus while there was a popup. */
  #waiting: HTMLElement | null = null;

  /** Whether there is a popup that is not on its way out. */
  get isOpen(): boolean {
    return this.#phase !== null && this.#phase !== "closing";
  }

  get waitingEditor(): HTMLElement | null {
    return this.#waiting;
  }

  /** Whether an open popup keeps focus from `editor`, such as one of a thread that just opened. */
  keepsFocusFrom(editor: HTMLElement): boolean {
    if (this.#phase === null || editor.closest("[data-t3-new-thread]")) return false;
    this.#waiting = editor;
    return this.isOpen;
  }

  show(phase: PopupPhase | null): void {
    this.#phase = phase;
  }

  /** Takes the popup away at once, so that what comes next can have focus. */
  leave(): void {
    this.#phase = this.#waiting = null;
  }
}
