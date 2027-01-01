// A bb harness thread runs on the bb server, so it has no environment of its
// own (`environmentId` is null); it works in the environments it made or had
// attached (`workEnvironmentIds`). GenUI shows, reads and opens that thread's
// checkout files, and its changes, from the first of those that is ready.
//
// A work environment stands in only as the checkout. It never makes its host
// eligible for /tmp reads: that authority stays with the thread's own
// environment and its thread storage (server/files/thread-files.ts, app/reply/Fence.tsx).

/** The fields of a thread that say where it works; `workEnvironmentIds` is absent before bb 0.52. */
export interface WorkingThread {
  readonly environmentId: string | null;
  readonly workEnvironmentIds?: readonly string[];
}

/** Reads one environment, as `sdk.environments` does on the server and in the app. */
export interface EnvironmentReader<Environment extends { readonly status: string }> {
  readonly environments: {
    get(args: { environmentId: string; signal?: AbortSignal }): Promise<Environment>;
  };
}

/** What a thread with no environment of its own works in. */
export type WorkEnvironment<Environment> =
  | { readonly status: "found"; readonly environment: Environment }
  /** bb is still creating the first one: its checkout will be there. */
  | { readonly status: "pending" }
  /** The thread runs in its own environment, works in none, or none of them can be used. */
  | { readonly status: "none" }
  /** bb could not say: the read of the work environment failed. */
  | { readonly status: "failed"; readonly message: string };

const READY = "ready";

/** Whether bb is still creating an environment with this status. Its path and git state mean nothing until it is done. */
export function isSettingUp(status: unknown): boolean {
  return status === "creating" || status === "provisioning";
}

/** Said in words where a reader can't see the loading state (markdown, the agent's checks). */
export const SETTING_UP = "BB is still setting up this thread's checkout";

/**
 * The checkout path `environment` gives `thread`, or null: the thread's own
 * environment always stands in; a work environment only once it is ready.
 */
export function checkoutRoot(
  thread: WorkingThread,
  environment: { readonly status: string; readonly path?: unknown } | null,
): string | null {
  if (environment === null || typeof environment.path !== "string") return null;
  return thread.environmentId !== null || environment.status === READY ? environment.path : null;
}

/** The id of the environment holding a thread's checkout, as far as the thread alone says: its own, else its first work environment. */
export function checkoutEnvironmentId(thread: WorkingThread): string | null {
  return thread.environmentId ?? thread.workEnvironmentIds?.[0] ?? null;
}

/**
 * The work environment standing in for a thread with none of its own. bb
 * lists ready work environments first, so only the first needs reading.
 */
export async function workEnvironment<Environment extends { readonly status: string }>(
  sdk: EnvironmentReader<Environment>,
  thread: WorkingThread,
  signal?: AbortSignal,
): Promise<WorkEnvironment<Environment>> {
  if (thread.environmentId !== null) return { status: "none" };
  const first = thread.workEnvironmentIds?.[0];
  if (first === undefined) return { status: "none" };
  let environment: Environment;
  try {
    environment = await sdk.environments.get({ environmentId: first, signal });
  } catch (cause) {
    return { status: "failed", message: cause instanceof Error ? cause.message : String(cause) };
  }
  if (environment.status === READY) return { status: "found", environment };
  return { status: isSettingUp(environment.status) ? "pending" : "none" };
}
