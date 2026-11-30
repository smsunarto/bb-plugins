/**
 * Crew telemetry as the banner and the Overview show it: whose move it is and
 * how long the crew has been at it. Pure, so the app bundle imports it.
 */

/** The crew fields telemetry reads; `since` and `reportedAt` are absent from older servers. */
export type CrewActivity = {
  state: "working" | "needs-input" | "errored" | "idle";
  /** When its current stretch began: its last tell from the Captain or its last report, whichever is later. */
  since?: number | null;
  /** When it last posted a report; null when it never has. */
  reportedAt?: number | null;
};

/**
 * Whose move it is: the user's while the crew waits on a bb interaction, the
 * Captain's when an idle crew has reported since it was last told, else null.
 */
export function crewWaitingOn(crew: CrewActivity): "user" | "captain" | null {
  if (crew.state === "needs-input") return "user";
  const reported = crew.reportedAt ?? null;
  if (crew.state !== "idle" || reported === null) return null;
  return crew.since === undefined || crew.since === null || reported >= crew.since
    ? "captain"
    : null;
}

/** `45s`, `4m 05s`, `2h 05m`: a stretch of work, steady in width as it ticks. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${pad(minutes % 60)}m` : `${Math.floor(hours / 24)}d`;
}
