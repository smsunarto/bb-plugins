import type { ComposerSelection } from "@get-bb/plugin-sdk/app";

/** The values picked by hand. The project is left out: choosing one is what a preset is for. */
export interface Picked extends Omit<ComposerSelection, "projectId"> {
  /** The machine, by host id. */
  machine?: string;
  /** The environment provider picked on that machine. */
  workspace?: string;
  /** Only an environment on no machine of its own to name: a reused one, or a new machine's. */
  environment?: ComposerSelection["environment"];
}

export function withoutUnset<T extends object>(values: T): T {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as T;
}

/** Why BB applied something other than the pick, or null when it applied it. */
export function refusedSettingMessage(
  requested: ComposerSelection,
  applied: ComposerSelection,
): string | null {
  if (requested.projectId && applied.projectId !== requested.projectId) {
    return "BB kept the current project for this composer.";
  }
  if (requested.providerId && applied.providerId !== requested.providerId) {
    return "BB kept the current provider for this composer.";
  }
  if (requested.model && applied.model !== requested.model) {
    return "BB kept the current model for this composer.";
  }
  if (requested.reasoningLevel && applied.reasoningLevel !== requested.reasoningLevel) {
    return "This model does not support that effort.";
  }
  if (requested.serviceTier && applied.serviceTier !== requested.serviceTier) {
    return "This model does not offer that speed.";
  }
  if (requested.permissionMode && applied.permissionMode !== requested.permissionMode) {
    return "BB kept the current permission mode.";
  }
  return null;
}
