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
  capabilities?: unknown;
  post: (message: unknown) => void;
  request?: (kind: string, payload: unknown) => Promise<unknown>;
  subscribe?: (listener: (event: unknown) => void) => () => void;
}

const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set(NATIVE_CAPABILITIES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNativeCapability(value: unknown): value is NativeCapability {
  return typeof value === "string" && KNOWN_CAPABILITIES.has(value);
}

function readBridge(): NativeBridge | null {
  if (typeof window === "undefined") return null;
  try {
    const win: unknown = window;
    if (!isRecord(win) || !isRecord(win.bb)) return null;
    const native = win.bb.native;
    if (!isRecord(native) || typeof native.post !== "function") return null;
    const post = native.post;
    const request = native.request;
    const subscribe = native.subscribe;
    return {
      capabilities: native.capabilities,
      post: (message) => {
        post.call(native, message);
      },
      request:
        typeof request === "function"
          ? (kind, payload) => Promise.resolve(request.call(native, kind, payload))
          : undefined,
      subscribe:
        typeof subscribe === "function"
          ? (listener) => {
              const unsubscribe: unknown = subscribe.call(native, listener);
              return typeof unsubscribe === "function"
                ? () => {
                    unsubscribe();
                  }
                : () => {};
            }
          : undefined,
    };
  } catch {
    return null;
  }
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
  return nativeCapabilities().includes(capability);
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
  if (bridge === null || !readCapabilities(bridge).includes("haptic")) return false;
  try {
    bridge.post({ type: "haptic", kind: HAPTIC_SHELL_KINDS[kind] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Open the native share sheet through the mobile bridge, falling back to
 * `navigator.share` when available.
 *
 * Returns `true` when a share sheet handled the request (including when the
 * user dismisses it), or `false` when no sheet is available or sharing fails.
 */
export async function share(payload: SharePayload): Promise<boolean> {
  const cleaned: SharePayload = {};
  if (payload.title !== undefined) cleaned.title = payload.title;
  if (payload.text !== undefined) cleaned.text = payload.text;
  if (payload.url !== undefined) cleaned.url = payload.url;
  if (cleaned.title === undefined && cleaned.text === undefined && cleaned.url === undefined) {
    return false;
  }

  const bridge = readBridge();
  const bridgeCanAccept =
    (cleaned.text !== undefined || cleaned.url !== undefined) &&
    (cleaned.url === undefined || isHttpUrl(cleaned.url));
  if (
    bridge !== null &&
    bridge.request !== undefined &&
    bridgeCanAccept &&
    readCapabilities(bridge).includes("share")
  ) {
    try {
      await bridge.request("share", cleaned);
      return true;
    } catch {
      // Fall through to Web Share API if the native request fails or times out.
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
  if (bridge === null || bridge.subscribe === undefined) return () => {};
  try {
    return bridge.subscribe((event) => {
      if (isRecord(event) && event.type === "resume") cb();
    });
  } catch {
    return () => {};
  }
}
