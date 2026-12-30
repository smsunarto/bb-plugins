// Refusal notices outlive the pane. Drop them between tests.
import { afterEach } from "vite-plus/test";
import { resetDismissals } from "../src/app/banner-dismiss.tsx";
afterEach(() => {
  resetDismissals();
});
