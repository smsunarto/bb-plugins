import { describe, expect, it, vi } from "vite-plus/test";
import { createSendDisposition } from "./send-disposition";

describe("createSendDisposition", () => {
  it("answers the send it was armed for, once", () => {
    const disposition = createSendDisposition();
    disposition.arm("popup");
    expect(disposition.take()).toBe("popup");
    expect(disposition.take()).toBe("thread");
  });

  it("forgets a send that bb refused before the next one", () => {
    vi.useFakeTimers();
    const disposition = createSendDisposition();
    disposition.arm("page");
    vi.runAllTimers();
    expect(disposition.take()).toBe("thread");
    vi.useRealTimers();
  });

  it("keeps the reset of one send from taking what the next was armed with", () => {
    const resets: (() => void)[] = [];
    vi.stubGlobal("setTimeout", (reset: () => void) => resets.push(reset));
    try {
      const disposition = createSendDisposition();
      disposition.arm("popup");
      disposition.take();
      disposition.arm("page");
      resets[0]!();
      expect(disposition.take()).toBe("page");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
