import { afterEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { renderHook } = await import("@testing-library/react");
const { useSendHaptic } = await import("../src/app/send-haptic.tsx");

function installBridge(capabilities: string[]) {
  const posted: unknown[] = [];
  (window as { bb?: unknown }).bb = {
    native: { bridgeVersion: 5, capabilities, post: (message: unknown) => posted.push(message) },
  };
  return posted;
}

afterEach(() => {
  delete (window as { bb?: unknown }).bb;
});

test("plays one light haptic each time the composer starts sending", () => {
  const posted = installBridge(["haptic"]);
  const { rerender } = renderHook(({ submitting }) => useSendHaptic(submitting), {
    initialProps: { submitting: false },
  });
  rerender({ submitting: true });
  rerender({ submitting: true });
  rerender({ submitting: false });
  rerender({ submitting: true });
  expect(posted).toEqual([
    { type: "haptic", kind: "impact-light" },
    { type: "haptic", kind: "impact-light" },
  ]);
});

test("stays silent when mounted mid-send or when the shell lacks haptics", () => {
  const posted = installBridge(["badge"]);
  const { rerender } = renderHook(({ submitting }) => useSendHaptic(submitting), {
    initialProps: { submitting: false },
  });
  rerender({ submitting: true });
  expect(posted).toEqual([]);

  const midSend = installBridge(["haptic"]);
  renderHook(() => useSendHaptic(true));
  expect(midSend).toEqual([]);
});
