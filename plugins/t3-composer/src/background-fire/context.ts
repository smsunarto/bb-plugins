import { createContext } from "react";

/**
 * What a send from the popup leaves on screen: the thread it started, the page behind the popup,
 * or the popup itself, ready for the next prompt.
 */
export type AfterSend = "thread" | "page" | "popup";

export interface NewThreadPopupDispatchApi {
  /** Shared scope key linking Popup's submit handler and its inner ModelPicker/FanoutBar. */
  fanoutScopeKey: string;
  /** Says what the NewThreadComposer submit that follows at once shows. Others show the thread. */
  armSend: (after: AfterSend) => void;
}

export const NewThreadPopupDispatchContext = createContext<NewThreadPopupDispatchApi | null>(null);
