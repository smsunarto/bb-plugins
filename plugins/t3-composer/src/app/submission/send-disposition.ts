import type { AfterSend } from "../../core/submission";

/**
 * Carries what the popup shows after a send from the composer that sends to the popup's own submit
 * handler, which bb calls in between. bb may refuse a send without calling it, so what was armed
 * is good only until the current task ends and never reaches a later send.
 */
export function createSendDisposition() {
  let armed: { after: AfterSend } | null = null;
  return {
    /** Says what the send that follows at once shows. */
    arm(after: AfterSend) {
      const mine = { after };
      armed = mine;
      setTimeout(() => {
        if (armed === mine) armed = null;
      }, 0);
    },
    /** What this send shows. One that bb started itself, such as a scheduled one, shows its thread. */
    take(): AfterSend {
      const after = armed?.after ?? "thread";
      armed = null;
      return after;
    },
  };
}
