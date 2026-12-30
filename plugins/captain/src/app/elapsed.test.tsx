// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { SurfaceLive, CrewClock } from "./elapsed.tsx";

afterEach(cleanup);

test("a crew clock renders nothing while its surface is hidden", () => {
  const crew = { state: "working" as const, since: Date.now() - 5_000 };
  const shown = render(<CrewClock crew={crew} />);
  expect(shown.container.querySelector("[data-captain-elapsed]")).not.toBeNull();
  shown.unmount();
  const hidden = render(
    <SurfaceLive value={false}>
      <CrewClock crew={crew} />
    </SurfaceLive>,
  );
  expect(hidden.container.textContent).toBe("");
});

test("a report under a minute old reads just now, then whole minutes", () => {
  const fresh = render(
    <CrewClock crew={{ state: "idle", since: Date.now(), reportedAt: Date.now() }} />,
  );
  expect(fresh.container.textContent).toBe("just now");
  fresh.unmount();
  const at = Date.now() - 5 * 60_000 - 30_000;
  const old = render(<CrewClock crew={{ state: "idle", since: at, reportedAt: at }} />);
  expect(old.container.textContent).toMatch(/^5m ago$/u);
});
