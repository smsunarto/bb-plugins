import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { CatalogRouting } from "./catalog";

/** One string per machine and project a list is read for. */
export function routingKey(routing: CatalogRouting): string {
  switch (routing.kind) {
    case "environment":
      return `env:${routing.environmentId}`;
    case "host":
      return `host:${routing.hostId}:${routing.projectId ?? ""}`;
    case "primary":
      return `primary:${routing.projectId ?? ""}`;
  }
}

/** One string per provider's list on a machine. */
export function catalogKey(routing: CatalogRouting, providerId: string): string {
  return `${routingKey(routing)}|${providerId}`;
}

/** How `providers.models` is told which machine to ask. */
export function routingArgs(routing: CatalogRouting) {
  switch (routing.kind) {
    case "environment":
      return { environmentId: routing.environmentId };
    case "host":
      return {
        hostId: routing.hostId,
        ...(routing.projectId ? { projectId: routing.projectId } : {}),
      };
    case "primary":
      return routing.projectId ? { projectId: routing.projectId } : {};
  }
}

/**
 * A thread composer reads the machine of the environment bb names in its scope, or bb's primary
 * machine while the thread has none. bb updates the scope when the thread gets an environment.
 */
export function threadRouting(environmentId: string | null): CatalogRouting {
  return environmentId ? { kind: "environment", environmentId } : { kind: "primary" };
}

export function newThreadRouting(selection: ComposerSelection | null): CatalogRouting {
  const environment = selection?.environment;
  const projectId = selection?.projectId;
  const withProject = projectId ? { projectId } : {};
  switch (environment?.type) {
    case "reuse":
      return { kind: "environment", environmentId: environment.environmentId };
    case "host":
      return environment.hostId
        ? { kind: "host", hostId: environment.hostId, ...withProject }
        : { kind: "primary", ...withProject };
    case "provider":
      return environment.machine?.type === "existing"
        ? { kind: "host", hostId: environment.machine.hostId, ...withProject }
        : { kind: "primary", ...withProject };
    default:
      return { kind: "primary", ...withProject };
  }
}
