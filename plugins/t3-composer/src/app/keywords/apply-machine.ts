import type {
  ComposerSelection,
  PluginBrowserBbSdk,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import {
  environmentChoices,
  environmentForHost,
  placementOf,
  placementSelection,
} from "../../core/placement";
import { applySelection } from "../composer/apply-selection";
import type { KeywordMachine } from "../../core/setting-keywords";

const DEADLINE_MS = 10_000;

type Outcome = { applied: ComposerSelection | null; error: string | null };

function message(reason: unknown) {
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return "BB took too long to answer.";
  }
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Moves a new-thread composer to `machine` the way the machine picker does: the environment
 * already chosen, when that machine offers it for the project, or else the machine's first
 * usable one. `current` is the selection the pick starts from, so a project typed just before
 * the machine is the one its environments are read for. `live` says whether the composer is
 * still mounted; once it is not, the pick stops before it changes anything. Never rejects.
 */
export async function applyMachine(
  sdk: Pick<PluginBrowserBbSdk, "environments" | "projects">,
  composer: Pick<PluginComposerApi, "setSelection">,
  current: ComposerSelection | null,
  machine: KeywordMachine,
  live: () => boolean = () => true,
): Promise<Outcome> {
  const projectId = current?.projectId;
  if (!projectId) return { applied: null, error: "Pick a project before a machine." };
  let providerId: string | undefined;
  try {
    const signal = AbortSignal.timeout(DEADLINE_MS);
    const [providers, project] = await Promise.all([
      sdk.environments.listProviders({ projectId, signal }),
      sdk.projects.get({ projectId, signal }),
    ]);
    const choices = environmentChoices(providers, project, machine.id);
    providerId = environmentForHost(choices, placementOf(current.environment).providerId)?.id;
  } catch (reason) {
    return { applied: null, error: message(reason) };
  }
  if (!live()) return { applied: null, error: null };
  if (!providerId) {
    return { applied: null, error: `This project has no environment on ${machine.name}.` };
  }
  return applyPlacement(composer, machine.id, providerId);
}

/** Applies an environment on a machine. It landed only if both of them did. Never rejects. */
export async function applyPlacement(
  composer: Pick<PluginComposerApi, "setSelection">,
  hostId: string,
  providerId: string,
): Promise<Outcome> {
  const { applied, error } = await applySelection(composer, placementSelection(hostId, providerId));
  if (error || !applied) return { applied, error };
  const landed = placementOf(applied.environment);
  if (landed.hostId !== hostId) return { applied, error: "BB kept the current machine." };
  if (landed.providerId !== providerId) {
    return { applied, error: "BB kept the current environment." };
  }
  return { applied, error: null };
}
