// Both Undo queues outlive the pane. Drop pending timers between tests.
import { afterEach } from "vitest";
import { resetDismissals } from "../src/app/banner-dismiss.tsx";
import { resetAnswerHolds } from "../src/app/triage-hold.ts";
afterEach(() => {
  resetDismissals();
  resetAnswerHolds();
});
