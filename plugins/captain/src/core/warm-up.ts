/**
 * How long Tasks may say it is still loading its copy of a team before that counts as a
 * failure. Tasks gives the same answer while Linear is away and nothing was loaded before, so
 * the wait must end.
 */
export const WARM_UP_MS = 60_000;
/** How soon a team still loading is read again. Tasks refuses it from memory, with no Linear call. */
export const WARM_UP_PROBE_MS = 2_000;

type Answer = { ok: boolean; error?: { code: string } };
const isWarming = (error: unknown) =>
  (error as { cause?: { code?: string } } | null)?.cause?.code === "warming";

/** Since when each team has been loading, over every whole-team read this client makes. */
export function warmUps(now: () => number = () => Date.now()) {
  const teams = new Map<string, { since: number; last: number }>();
  return {
    /** Record what one whole-team read answered, and hand the answer on. */
    note<T extends Answer>(team: string, answer: T): T {
      if (answer.ok) teams.delete(team);
      else if (answer.error?.code === "warming") {
        const seen = teams.get(team);
        const at = now();
        // Nobody asked for a while: this is a later restart, not the same wait.
        const same = seen !== undefined && at - seen.last <= WARM_UP_MS;
        teams.set(team, { since: same ? seen.since : at, last: at });
      }
      return answer;
    },
    /** Whether a failed read of the team only means that Tasks is still loading it. */
    loading(team: string, error: unknown): boolean {
      const seen = teams.get(team);
      return isWarming(error) && seen !== undefined && now() - seen.since < WARM_UP_MS;
    },
  };
}
export type WarmUps = ReturnType<typeof warmUps>;
