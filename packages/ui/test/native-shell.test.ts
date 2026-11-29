import { afterEach, describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import {
  NATIVE_CAPABILITIES,
  haptic,
  hasCapability,
  isNativeShell,
  nativeCapabilities,
  onResume,
  share,
  type HapticKind,
  type NativeCapability,
} from "../registry/lib/native-shell.ts";

installDom();

interface FakeBridgeOptions {
  bridgeVersion?: unknown;
  capabilities?: readonly unknown[];
  request?: ((kind: string, payload: unknown) => Promise<unknown>) | null;
  post?: (message: unknown) => void;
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
    post(message: unknown) {
      if (options.post) options.post(message);
      posted.push(message);
    },
    subscribe(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  if (options.request !== null) {
    bridge.request = (kind: string, payload: unknown) => {
      requests.push({ kind, payload });
      if (options.request) return options.request(kind, payload);
      return Promise.resolve({ shared: true });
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

function setNavigatorVibrate(fn: ((pattern: VibratePattern) => boolean) | undefined) {
  Object.defineProperty(navigator, "vibrate", {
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
  test("returns false and empty capabilities outside the shell without throwing", () => {
    expect(isNativeShell()).toBe(false);
    expect(nativeCapabilities()).toEqual([]);
    expect(hasCapability("haptic")).toBe(false);
  });

  test("ignores malformed globals and unusable bridge versions without throwing", () => {
    (window as { bb?: unknown }).bb = {
      native: { bridgeVersion: 5, post: "not-a-function", capabilities: ["haptic"] },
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
      native: { bridgeVersion: 5, post: () => {}, capabilities: "not-an-array" },
    };
    expect(isNativeShell()).toBe(true);
    expect(nativeCapabilities()).toEqual([]);
  });

  test("accepts usable bridge versions including older and newer peers", () => {
    for (const bridgeVersion of [1, 5, 99]) {
      installFakeBridge({ bridgeVersion, capabilities: ["haptic"] });
      expect(isNativeShell()).toBe(true);
      expect(nativeCapabilities()).toEqual(["haptic"]);
    }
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

describe("haptic", () => {
  test("maps each vocabulary kind to the shell kind", () => {
    const { posted } = installFakeBridge({ capabilities: ["haptic"] });
    const kinds: HapticKind[] = ["selection", "light", "success", "warning"];
    for (const kind of kinds) {
      expect(haptic(kind)).toBe(true);
    }
    expect(posted).toEqual([
      { type: "haptic", kind: "selection" },
      { type: "haptic", kind: "impact-light" },
      { type: "haptic", kind: "success" },
      { type: "haptic", kind: "warning" },
    ]);
  });

  test("no-ops outside the shell and does not call navigator.vibrate", () => {
    let vibrated = 0;
    setNavigatorVibrate(() => {
      vibrated++;
      return true;
    });
    expect(haptic("selection")).toBe(false);
    expect(vibrated).toBe(0);
  });

  test("no-ops when the shell lacks the haptic capability", () => {
    const { posted } = installFakeBridge({ capabilities: ["share", "badge"] });
    let vibrated = 0;
    setNavigatorVibrate(() => {
      vibrated++;
      return true;
    });
    expect(haptic("light")).toBe(false);
    expect(posted).toEqual([]);
    expect(vibrated).toBe(0);
  });
});

describe("share", () => {
  test("uses the native bridge share request and strips undefined fields", async () => {
    const { requests } = installFakeBridge({
      capabilities: ["share"],
      request: async () => ({ shared: true }),
    });
    const handled = await share({
      title: "BBP-165",
      text: undefined,
      url: "https://scott.getbb.app/threads/thr_1",
    });
    expect(handled).toBe(true);
    expect(requests).toEqual([
      {
        kind: "share",
        payload: { title: "BBP-165", url: "https://scott.getbb.app/threads/thr_1" },
      },
    ]);
  });

  test("treats a dismissed native share sheet as handled without falling back", async () => {
    let webShareCalls = 0;
    setNavigatorShare(async () => {
      webShareCalls++;
    });
    installFakeBridge({
      capabilities: ["share"],
      request: async () => ({ shared: false }),
    });
    expect(await share({ text: "hello" })).toBe(true);
    expect(webShareCalls).toBe(0);
  });

  test("returns false without calling navigator.share when the native bridge request rejects or times out", async () => {
    let webShareCalls = 0;
    setNavigatorShare(async () => {
      webShareCalls++;
    });
    installFakeBridge({
      capabilities: ["share"],
      request: async () => {
        throw new Error("native request timed out");
      },
    });

    expect(await share({ text: "still showing native sheet" })).toBe(false);
    expect(webShareCalls).toBe(0);

    installFakeBridge({
      capabilities: ["share"],
      request: async () => {
        throw new Error("native request failed");
      },
    });
    expect(await share({ url: "https://scott.getbb.app/threads/thr_1" })).toBe(false);
    expect(webShareCalls).toBe(0);
  });

  test("falls back to navigator.share when the shell lacks the share capability or request method", async () => {
    const webShares: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) webShares.push(data);
    });
    const { requests } = installFakeBridge({ capabilities: ["haptic"] as NativeCapability[] });

    expect(await share({ title: "Note", text: "Body" })).toBe(true);
    expect(requests).toEqual([]);
    expect(webShares).toEqual([{ title: "Note", text: "Body" }]);

    installFakeBridge({ capabilities: ["share"], request: null });
    expect(await share({ text: "Missing request" })).toBe(true);
    expect(webShares).toEqual([{ title: "Note", text: "Body" }, { text: "Missing request" }]);

    setNavigatorShare(undefined);
    expect(await share({ text: "Missing request and navigator.share" })).toBe(false);
  });

  test("routes schema-ineligible or oversized payloads straight to navigator.share without hitting the bridge", async () => {
    const webShares: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) webShares.push(data);
    });
    const { requests } = installFakeBridge({ capabilities: ["share"] });

    // Boundary values still go through the native bridge.
    const maxTitle = "t".repeat(200);
    const maxText = "x".repeat(4000);
    expect(await share({ title: maxTitle, text: maxText })).toBe(true);
    expect(requests).toEqual([{ kind: "share", payload: { title: maxTitle, text: maxText } }]);
    expect(webShares).toEqual([]);

    // Over-limit title/text, missing text/url, and non-http url skip the bridge.
    requests.length = 0;
    const longTitle = "t".repeat(201);
    const longText = "x".repeat(4001);
    expect(await share({ title: longTitle, text: "ok" })).toBe(true);
    expect(await share({ text: longText })).toBe(true);
    expect(await share({ title: "Only a title" })).toBe(true);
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

    (window as { bb?: unknown }).bb = {
      native: { bridgeVersion: 5, post: () => {}, capabilities: [] },
    };
    const unsubMissing = onResume(() => {});
    expect(() => unsubMissing()).not.toThrow();
  });
});
