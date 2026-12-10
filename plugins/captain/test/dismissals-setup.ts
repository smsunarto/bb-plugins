// The banner's pending Dismisses live at module level for the running client
// (src/app/banner-dismiss.tsx); drop them between cases so none leaks into the next.
import { afterEach } from "vitest";
import { resetDismissals } from "../src/app/banner-dismiss.tsx";

afterEach(() => resetDismissals());
