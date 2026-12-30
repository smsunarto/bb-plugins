/** The page `toolbar-clearance.test.ts` opens in Chromium: the real toolbar, over bb's composer. */
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { keepToolbarClear } from "../lib/toolbar-clearance.ts";
import { Agentation } from "../vendor/agentation/dist/index.mjs";

function Page() {
  useEffect(() => {
    if (location.hash === "#before") return;
    const stop = keepToolbarClear();
    addEventListener("stop-clearance", stop, { once: true });
    return stop;
  }, []);
  return <Agentation className="bb-agentation-toolbar" active hideLauncher />;
}

createRoot(document.querySelector("#toolbar")!).render(<Page />);
