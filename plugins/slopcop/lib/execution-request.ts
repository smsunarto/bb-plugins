import type { ThreadRequest } from "./types";

export type PermissionMode = "auto" | "accept-edits" | "full";
export type ExecutionField =
  | "providerId"
  | "model"
  | "reasoningLevel"
  | "serviceTier"
  | "permissionMode";

/**
 * The least permissive mode a provider offers: `auto`, then `accept-edits`.
 * Undefined when it offers only `full` or its modes are unknown, so the user
 * must choose: SlopCop runs untrusted code, and only a person may grant Full Access.
 */
export function safePermissionMode(
  modes: readonly string[] | undefined,
): PermissionMode | undefined {
  if (modes?.includes("auto")) return "auto";
  if (modes?.includes("accept-edits")) return "accept-edits";
  return undefined;
}

/**
 * Records who set `fields`: the user's own change marks them explicit, and a
 * value SlopCop or bb filled in drops any earlier mark.
 */
export function markSources(
  request: ThreadRequest,
  fields: readonly ExecutionField[],
  explicit: boolean,
): Record<string, unknown> {
  const sources: Record<string, unknown> =
    typeof request.executionInputSources === "object" && request.executionInputSources !== null
      ? { ...(request.executionInputSources as Record<string, unknown>) }
      : {};
  for (const field of fields) {
    if (explicit) sources[field] = "explicit";
    else delete sources[field];
  }
  return sources;
}

/**
 * Sets the permission SlopCop chooses on its own, after a project or provider
 * change: the provider's least permissive mode, or none until the user picks.
 */
export function settlePermission(
  request: ThreadRequest,
  modes: readonly string[] | undefined,
): ThreadRequest {
  return {
    ...request,
    permissionMode: safePermissionMode(modes),
    executionInputSources: markSources(request, ["permissionMode"], false),
  };
}

/**
 * The request saves over RPC, which refuses `undefined`: a cleared field is
 * left out instead, so the thread takes bb's default for it.
 */
export function withoutUndefined(request: ThreadRequest): ThreadRequest {
  return Object.fromEntries(
    Object.entries(request).filter(([, field]) => field !== undefined),
  ) as ThreadRequest;
}
