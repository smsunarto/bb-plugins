// What this window remembers of a Captain outlives the pane. Forget it between tests.
import { afterEach } from "vite-plus/test";
import { captainUi } from "../src/app/captain-ui.ts";
afterEach(() => captainUi.clear());
