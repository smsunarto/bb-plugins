import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import {
  NATIVE_CAPABILITIES,
  clipCodePoints,
  fitSharePayload,
  haptic,
  hasCapability,
  isNativeShell,
  nativeCapabilities,
  onResume,
  resolveHttpShareUrl,
  share,
} from "../src/lib/native-shell.ts";

installDom();

interface FakeBridgeOptions {
  bridgeVersion?: unknown;
  capabilities?: readonly unknown[];
  request?: ((kind: string, payload: unknown) => Promise<unknown>) | null;
  post?: ((message: unknown) => void) | null;
  subscribe?: ((listener: (event: unknown) => void) => () => void) | null;
}

function installFakeBridge(options: FakeBridgeOptions = {}) {
  const posted: unknown[] = [];
  const requests: { kind: string; payload: unknown }[] = [];
  const listeners = new Set<(event: unknown) => void>();

  const bridge: Record<string, unknown> = {
    bridgeVersion: "bridgeVersion" in options ? options.bridgeVersion : 5,
    appVersion: "0.50.0",
    platform: "ios",
    profileMode: "connect",
    secureContext: true,
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
    capabilities: options.capabilities ?? [...NATIVE_CAPABILITIES],
  };

  if (options.post !== null) {
    bridge.post = (message: unknown) => {
      if (options.post) options.post(message);
      posted.push(message);
    };
  }

  if (options.request !== null) {
    bridge.request = (kind: string, payload: unknown) => {
      requests.push({ kind, payload });
      if (options.request) return options.request(kind, payload);
      return Promise.resolve({ shared: true });
    };
  }

  if (options.subscribe !== null) {
    bridge.subscribe = (listener: (event: unknown) => void) => {
      if (options.subscribe) return options.subscribe(listener);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
  }

  (window as { bb?: unknown }).bb = { native: bridge };

  return {
    posted,
    requests,
    listeners,
    emit(event: unknown) {
      for (const listener of listeners) listener(event);
    },
  };
}

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
const originalVibrate = Object.getOwnPropertyDescriptor(navigator, "vibrate");

function setNavigatorShare(fn: ((data?: ShareData) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, "share", {
    configurable: true,
    writable: true,
    value: fn,
  });
}

afterEach(() => {
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
  if (originalVibrate) Object.defineProperty(navigator, "vibrate", originalVibrate);
  else Reflect.deleteProperty(navigator, "vibrate");
});

describe("shell detection and capabilities", () => {
  test("requires post and a usable bridgeVersion for isNativeShell and haptic", () => {
    installFakeBridge({ post: null });
    expect(isNativeShell()).toBe(false);
    expect(nativeCapabilities()).toEqual([]);

    // Post-only bridges (e.g. minimal haptic fakes) still satisfy isNativeShell() and haptic().
    const postOnly = installFakeBridge({
      request: null,
      subscribe: null,
      capabilities: ["haptic"],
    });
    expect(isNativeShell()).toBe(true);
    expect(nativeCapabilities()).toEqual(["haptic"]);
    expect(haptic("selection")).toBe(true);
    expect(postOnly.posted).toEqual([{ type: "haptic", kind: "selection" }]);

    (window as { bb?: unknown }).bb = {
      native: {
        bridgeVersion: 5,
        post: "not-a-function",
        request: async () => null,
        subscribe: () => () => {},
        capabilities: ["haptic"],
      },
    };
    expect(isNativeShell()).toBe(false);
    expect(nativeCapabilities()).toEqual([]);

    for (const bridgeVersion of [undefined, 0, -1, 1.5, Number.NaN, "5", null]) {
      installFakeBridge({ bridgeVersion });
      expect(isNativeShell()).toBe(false);
      expect(nativeCapabilities()).toEqual([]);
      expect(haptic("selection")).toBe(false);
    }

    (window as { bb?: unknown }).bb = {
      native: {
        bridgeVersion: 5,
        post: () => {},
        capabilities: "not-an-array",
      },
    };
    expect(isNativeShell()).toBe(true);
    expect(nativeCapabilities()).toEqual([]);
  });

  test("reads advertised capabilities from the handshake and filters invalid entries", () => {
    installFakeBridge({
      capabilities: ["haptic", "share", "unknown-future", 42, null, "safe-area"],
    });
    expect(isNativeShell()).toBe(true);
    expect(nativeCapabilities()).toEqual(["haptic", "share", "safe-area"]);
    expect(hasCapability("haptic")).toBe(true);
    expect(hasCapability("share")).toBe(true);
    expect(hasCapability("badge")).toBe(false);
  });
});

describe("share", () => {
  test("counts title and text bridge limits in Unicode code points and routes oversized or ineligible payloads to navigator.share", async () => {
    const webShares: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) webShares.push(data);
    });
    const { requests } = installFakeBridge({ capabilities: ["share"] });

    // 200 and 4000 astral-plane emoji are 400 and 8000 UTF-16 code units, but within the code-point limits.
    const maxTitle = "😀".repeat(200);
    const maxText = "😀".repeat(4000);
    expect(maxTitle.length).toBe(400);
    expect(maxText.length).toBe(8000);
    expect(await share({ title: maxTitle, text: maxText })).toBe(true);
    expect(requests).toEqual([{ kind: "share", payload: { title: maxTitle, text: maxText } }]);
    expect(webShares).toEqual([]);

    // Over-limit code points, missing text/url (including empty strings), and non-http url skip the bridge.
    requests.length = 0;
    const longTitle = "😀".repeat(201);
    const longText = "😀".repeat(4001);
    expect(await share({ title: longTitle, text: "ok" })).toBe(true);
    expect(await share({ text: longText })).toBe(true);
    expect(await share({ title: "Only a title", text: "" })).toBe(true);
    expect(await share({ url: "javascript:alert(1)" })).toBe(true);
    expect(requests).toEqual([]);
    expect(webShares).toEqual([
      { title: longTitle, text: "ok" },
      { text: longText },
      { title: "Only a title" },
      { url: "javascript:alert(1)" },
    ]);
  });

  test("treats navigator.share AbortError as handled and other errors as unhandled", async () => {
    setNavigatorShare(async () => {
      const error = new Error("cancelled");
      error.name = "AbortError";
      throw error;
    });
    expect(await share({ text: "hello" })).toBe(true);

    setNavigatorShare(async () => {
      const error = new Error("blocked");
      error.name = "NotAllowedError";
      throw error;
    });
    expect(await share({ text: "hello" })).toBe(false);
  });

  test("returns false when neither bridge nor navigator.share is available or payload is empty", async () => {
    setNavigatorShare(undefined);
    expect(await share({ text: "hello" })).toBe(false);
    installFakeBridge({ capabilities: ["share"] });
    expect(await share({})).toBe(false);
    expect(await share({ title: "", text: "", url: "" })).toBe(false);
  });
});

describe("onResume", () => {
  test("invokes the callback only for resume events and stops after unsubscribe", () => {
    const { emit, listeners } = installFakeBridge();
    let count = 0;
    const unsubscribe = onResume(() => {
      count++;
    });

    emit({ type: "safe-area", safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
    emit({ type: "servers", servers: [] });
    emit(null);
    emit("resume");
    expect(count).toBe(0);

    emit({ type: "resume" });
    expect(count).toBe(1);

    unsubscribe();
    expect(listeners.size).toBe(0);
    emit({ type: "resume" });
    expect(count).toBe(1);
  });

  test("returns a no-op unsubscribe outside the shell or when subscribe is missing", () => {
    const unsubOutside = onResume(() => {});
    expect(() => unsubOutside()).not.toThrow();

    installFakeBridge({ subscribe: null });
    const unsubMissing = onResume(() => {});
    expect(() => unsubMissing()).not.toThrow();
  });
});

describe("share payload helpers", () => {
  test("resolveHttpShareUrl resolves app-relative hrefs on http(s) and rejects non-http URLs", () => {
    expect(resolveHttpShareUrl("/projects/proj_1/threads/thr_1")).toBe(
      `${window.location.origin}/projects/proj_1/threads/thr_1`,
    );
    expect(resolveHttpShareUrl("/threads/thr_personal")).toBe(
      `${window.location.origin}/threads/thr_personal`,
    );
    expect(resolveHttpShareUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveHttpShareUrl("")).toBeUndefined();
    expect(resolveHttpShareUrl(null)).toBeUndefined();
  });

  test("fitSharePayload clips oversized titles and bridge text and rejects empty payloads", () => {
    installFakeBridge({ capabilities: ["share"] });
    const longTitle = "😀".repeat(250);
    const longText = "😀".repeat(4050);

    const fitted = fitSharePayload({ title: longTitle, text: longText });
    expect(fitted).not.toBeNull();
    expect([...fitted!.title!].length).toBe(200);
    expect(fitted!.title!.endsWith("…")).toBe(true);
    expect([...fitted!.text!].length).toBe(4000);
    expect(fitted!.text!.endsWith("…")).toBe(true);

    // Title-only, blank text, or invalid URL return null so buttons never render dead actions.
    expect(fitSharePayload({ title: "Only a title" })).toBeNull();
    expect(fitSharePayload({ title: "Blank", text: "   \n  " })).toBeNull();
    expect(fitSharePayload({ title: "Bad url", url: "javascript:alert(1)" })).toBeNull();
    expect(
      fitSharePayload({ title: `  ${longTitle}  `, url: "https://scott.getbb.app/threads/thr_1" }),
    ).toEqual({
      title: clipCodePoints(longTitle, 200),
      url: "https://scott.getbb.app/threads/thr_1",
    });
  });
});
