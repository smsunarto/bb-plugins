export const NATIVE_CAPABILITIES = [
  "haptic",
  "badge",
  "share",
  "open-external",
  "safe-area",
  "open-native",
] as const;

export type NativeCapability = (typeof NATIVE_CAPABILITIES)[number];

/**
 * Shared haptic vocabulary for bb plugins:
 * - `selection`: tab, picker, drawer, and toggle changes
 * - `light`: send and light impact feedback
 * - `success`: completed turn
 * - `warning`: error or caution
 */
export type HapticKind = "selection" | "light" | "success" | "warning";

export type ShellHapticKind = "selection" | "impact-light" | "success" | "warning";

export const HAPTIC_SHELL_KINDS: Readonly<Record<HapticKind, ShellHapticKind>> = {
  selection: "selection",
  light: "impact-light",
  success: "success",
  warning: "warning",
};

export interface SharePayload {
  title?: string;
  text?: string;
  url?: string;
}

interface NativeBridge {
  bridgeVersion: number;
  capabilities?: unknown;
  post: (message: unknown) => void;
  request?: unknown;
  subscribe?: unknown;
}

interface ShareCapableBridge extends NativeBridge {
  request: (kind: string, payload: unknown) => Promise<unknown>;
}

const MINIMUM_BRIDGE_VERSION = 1;
export const MAX_SHARE_TITLE_CODE_POINTS = 200;
export const MAX_SHARE_TEXT_CODE_POINTS = 4000;
const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set(NATIVE_CAPABILITIES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBridgeUsable(version: unknown): version is number {
  return (
    typeof version === "number" && Number.isInteger(version) && version >= MINIMUM_BRIDGE_VERSION
  );
}

function isNativeBridge(value: unknown): value is NativeBridge {
  return isRecord(value) && typeof value.post === "function" && isBridgeUsable(value.bridgeVersion);
}

function readBridge(): NativeBridge | null {
  if (typeof window === "undefined") return null;
  const win: unknown = window;
  if (!isRecord(win) || !isRecord(win.bb)) return null;
  return isNativeBridge(win.bb.native) ? win.bb.native : null;
}

function isNativeCapability(value: unknown): value is NativeCapability {
  return typeof value === "string" && KNOWN_CAPABILITIES.has(value);
}

function bridgeHasCapability(bridge: NativeBridge, capability: NativeCapability): boolean {
  if (!Array.isArray(bridge.capabilities)) return false;
  for (const item of bridge.capabilities) {
    if (item === capability) return true;
  }
  return false;
}

function hasBridgeShare(bridge: NativeBridge | null): bridge is ShareCapableBridge {
  return (
    bridge !== null && typeof bridge.request === "function" && bridgeHasCapability(bridge, "share")
  );
}

function readCapabilities(bridge: NativeBridge): readonly NativeCapability[] {
  if (!Array.isArray(bridge.capabilities)) return [];
  return bridge.capabilities.filter(isNativeCapability);
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/** Clip `value` to at most `max` Unicode code points, adding "…" when truncated. */
export function clipCodePoints(value: string, max: number): string {
  if (max <= 0) return "";
  let count = 0;
  let cutIndex = 0;
  for (const ch of value) {
    count += 1;
    if (count < max) cutIndex += ch.length;
    if (count > max) return `${value.slice(0, cutIndex)}…`;
  }
  return value;
}

/**
 * Resolve an app-relative path (such as `PluginSidebarThread.href`) or http(s)
 * URL against the current window origin. Returns `undefined` off http(s).
 */
export function resolveHttpShareUrl(href: string | null | undefined): string | undefined {
  if (!href || typeof window === "undefined") return undefined;
  const { protocol, origin } = window.location;
  if (protocol !== "http:" && protocol !== "https:") return undefined;
  try {
    const resolved = new URL(href, origin);
    return resolved.protocol === "http:" || resolved.protocol === "https:"
      ? resolved.href
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fit a share payload to bridge limits (200 code-point title, 4000 code-point
 * text when using the native bridge) and reject payloads that would do nothing
 * (missing or blank text and missing/non-http(s) url).
 */
export function fitSharePayload(payload: SharePayload): SharePayload | null {
  const fitted: SharePayload = {};
  const trimmedTitle = payload.title?.trim();
  if (trimmedTitle) {
    fitted.title = clipCodePoints(trimmedTitle, MAX_SHARE_TITLE_CODE_POINTS);
  }
  if (payload.text !== undefined && payload.text.trim() !== "") {
    fitted.text = hasBridgeShare(readBridge())
      ? clipCodePoints(payload.text, MAX_SHARE_TEXT_CODE_POINTS)
      : payload.text;
  }
  if (payload.url !== undefined && payload.url !== "" && isHttpUrl(payload.url)) {
    fitted.url = payload.url;
  }
  if (fitted.text === undefined && fitted.url === undefined) return null;
  return fitted;
}

function canBridgeShare(payload: SharePayload): boolean {
  if (payload.text === undefined && payload.url === undefined) return false;
  if (payload.title !== undefined && codePointLength(payload.title) > MAX_SHARE_TITLE_CODE_POINTS) {
    return false;
  }
  if (payload.text !== undefined && codePointLength(payload.text) > MAX_SHARE_TEXT_CODE_POINTS) {
    return false;
  }
  if (payload.url !== undefined && !isHttpUrl(payload.url)) return false;
  return true;
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error.name === "AbortError";
}

export function isNativeShell(): boolean {
  return readBridge() !== null;
}

export function nativeCapabilities(): readonly NativeCapability[] {
  const bridge = readBridge();
  return bridge === null ? [] : readCapabilities(bridge);
}

export function hasCapability(capability: NativeCapability): boolean {
  const bridge = readBridge();
  return bridge !== null && bridgeHasCapability(bridge, capability);
}

let cachedShareEnv:
  | {
      bridge: NativeBridge | null;
      capabilities: unknown;
      capabilitiesLength: number;
      request: unknown;
      webShare: unknown;
      result: boolean;
    }
  | undefined;

/**
 * Whether sharing is available in the current environment — either through
 * the mobile shell bridge's `share` capability (with `request`) or the Web
 * Share API. Cached for the current bridge/navigator state so render paths
 * do not allocate on every call.
 */
export function canShare(): boolean {
  const bridge = readBridge();
  const capabilities = bridge?.capabilities;
  const capabilitiesLength = Array.isArray(capabilities) ? capabilities.length : -1;
  const request = bridge?.request;
  const webShare = typeof navigator !== "undefined" ? navigator.share : undefined;
  if (
    cachedShareEnv !== undefined &&
    cachedShareEnv.bridge === bridge &&
    cachedShareEnv.capabilities === capabilities &&
    cachedShareEnv.capabilitiesLength === capabilitiesLength &&
    cachedShareEnv.request === request &&
    cachedShareEnv.webShare === webShare
  ) {
    return cachedShareEnv.result;
  }
  const result = hasBridgeShare(bridge) || typeof webShare === "function";
  cachedShareEnv = { bridge, capabilities, capabilitiesLength, request, webShare, result };
  return result;
}

/**
 * Play a native haptic through the mobile shell bridge.
 *
 * No-ops outside the shell or when the shell lacks the `haptic` capability.
 * Does not fall back to `navigator.vibrate`: Chromium logs intervention
 * warnings for vibrations outside a direct user gesture (such as send effects
 * or tab observers), and iOS Safari does not implement the Vibration API.
 */
export function haptic(kind: HapticKind): boolean {
  const bridge = readBridge();
  if (bridge === null || !bridgeHasCapability(bridge, "haptic")) return false;
  bridge.post({ type: "haptic", kind: HAPTIC_SHELL_KINDS[kind] });
  return true;
}

/**
 * Open the native share sheet through the mobile bridge, or fall back to
 * `navigator.share` when the bridge cannot accept the share.
 *
 * Empty strings for `title`, `text`, or `url` are treated as absent. Title
 * (200) and text (4000) bridge limits are counted in Unicode code points to
 * match the shell's zod validation.
 *
 * Once the bridge path is chosen, returns `true` on resolve (including when
 * the user dismisses the native sheet) and `false` on reject without falling
 * through to `navigator.share`.
 *
 * Known limitation: the mobile bridge rejects pending non-clipboard requests
 * after 10s (`packages/mobile-bridge/src/inject.ts`). A native share sheet
 * held open longer than 10s causes `share()` to resolve to `false` even though
 * the sheet remains open; exempting or extending the `"share"` timeout requires
 * a follow-up change in `get-bb/bb`'s mobile bridge.
 */
export async function share(payload: SharePayload): Promise<boolean> {
  const cleaned: SharePayload = {};
  if (payload.title !== undefined && payload.title !== "") cleaned.title = payload.title;
  if (payload.text !== undefined && payload.text !== "") cleaned.text = payload.text;
  if (payload.url !== undefined && payload.url !== "") cleaned.url = payload.url;
  if (cleaned.title === undefined && cleaned.text === undefined && cleaned.url === undefined) {
    return false;
  }

  const bridge = readBridge();
  if (hasBridgeShare(bridge) && canBridgeShare(cleaned)) {
    try {
      await bridge.request("share", cleaned);
      return true;
    } catch {
      return false;
    }
  }

  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share(cleaned);
      return true;
    } catch (error) {
      return isAbortError(error);
    }
  }

  return false;
}

/**
 * Subscribe to the mobile shell's `resume` event (fired when the app returns to
 * the foreground). Returns an unsubscribe function, or a no-op outside the
 * shell.
 */
export function onResume(cb: () => void): () => void {
  const bridge = readBridge();
  if (bridge === null || typeof bridge.subscribe !== "function") return () => {};
  const unsubscribe = (bridge.subscribe as (listener: (event: unknown) => void) => () => void)(
    (event) => {
      if (isRecord(event) && event.type === "resume") cb();
    },
  );
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}
