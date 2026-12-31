import { createContext } from "react";
import type { AfterSend } from "../../core/submission";

/** What the New thread popup gives the composer inside it. Null in every other composer. */
export interface NewThreadPopupDispatchApi {
  /** Names the popup's picked models, for its submit handler and the pickers inside it alike. */
  fanoutScopeKey: string;
  /** Says what the popup shows after the send that follows at once. */
  armSend: (after: AfterSend) => void;
}

export const NewThreadPopupDispatchContext = createContext<NewThreadPopupDispatchApi | null>(null);
