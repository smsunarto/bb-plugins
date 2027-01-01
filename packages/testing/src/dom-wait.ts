// Gives Testing Library's waits 5 s instead of 1 s. The first test of a file also
// loads the code of the screen it opens, which takes over a second on a busy
// machine. A wait that succeeds still ends at once. Every test file runs this as setup.
import { createRequire } from "node:module";

/** Call it once there is a page: Testing Library reads `document` as it loads. */
export function waitLonger(): void {
  const { configure } = createRequire(import.meta.url)(
    "@testing-library/dom",
  ) as typeof import("@testing-library/dom");
  configure({ asyncUtilTimeout: 5_000 });
}

if (typeof document !== "undefined") waitLonger();
