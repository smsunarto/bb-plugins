// A bb harness thread runs on the bb server, so it has no environment of its
// own (`environmentId` is null); it works in the environments it made or had
// attached (`workEnvironmentIds`). GenUI reads that thread's files and changes
// from the first of those that is ready.

/** The fields of a thread that say where it works; `workEnvironmentIds` is absent before bb 0.52. */
export interface WorkingThread {
  readonly environmentId: string | null;
  readonly workEnvironmentIds?: readonly string[];
}

/** Reads one environment, as `sdk.environments` does on the server and in the app. */
export interface EnvironmentReader<Environment extends { readonly status: string }> {
  readonly environments: { get(args: { environmentId: string }): Promise<Environment> };
}

/**
 * The environment a thread with none of its own works in, or null: the thread
 * runs in its own environment, works in none, or none of them is ready. bb
 * lists ready work environments first, so only the first needs reading.
 */
export async function workEnvironment<Environment extends { readonly status: string }>(
  sdk: EnvironmentReader<Environment>,
  thread: WorkingThread,
): Promise<Environment | null> {
  if (thread.environmentId !== null) return null;
  const first = thread.workEnvironmentIds?.[0];
  if (first === undefined) return null;
  const environment = await sdk.environments.get({ environmentId: first }).catch(() => null);
  return environment?.status === "ready" ? environment : null;
}
