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
