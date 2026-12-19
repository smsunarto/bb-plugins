import { createContext } from "react";

export interface NewThreadPopupDispatchApi {
  /** Shared scope key linking Popup's submit handler and its inner ModelPicker/FanoutBar. */
  fanoutScopeKey: string;
  /** Marks the next NewThreadComposer submit as a background fire (do not close or navigate). */
  armBackgroundFire: () => void;
}

export const NewThreadPopupDispatchContext = createContext<NewThreadPopupDispatchApi | null>(null);
