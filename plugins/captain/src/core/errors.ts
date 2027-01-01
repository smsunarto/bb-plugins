/** Extract an HTTP status code from an SDK or fetch error, or null. */
export function httpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  if ("status" in error && typeof error.status === "number") return error.status;
  if (error instanceof Error) {
    const match = /^HTTP (\d{3})\b/u.exec(error.message);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether bb refused a plugin call itself: the plugin is not installed, or it is disabled
 * or failed to start. bb looks the plugin up before it runs anything, so nothing was written.
 */
export function pluginGone(error: unknown): "missing" | "stopped" | undefined {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "plugin_not_found") return "missing";
  return code === "plugin_not_running" ? "stopped" : undefined;
}
