// The banner's pending Dismisses live at module level for the running client
// (src/app/dismiss-store.ts); drop them between cases so none leaks into the next.
import { afterEach } from "vitest";
import { resetDismissals } from "../src/app/dismiss-store.ts";

afterEach(() => resetDismissals());
