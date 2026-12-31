import type { Picked } from "../../core/selection";
import { refusedSettingMessage } from "../../core/selection";
import type {
  ComposerSelection,
  PluginBrowserBbSdk,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { applySelection } from "../composer/apply-selection";
import {
  environmentChoices,
  environmentForHost,
  placementOf,
  placementSelection,
  type EnvironmentChoice,
} from "../../core/placement";
import type { Places } from "../machine-picker/machine-data";
import { listedModelName } from "../model-picker/catalog";
import { modelLabel } from "../../core/model-label";
import { permissionModeOption } from "../../core/permission-modes";
import type { HandPicks } from "./pick-by-hand";
import { destinationError, presetSelection, type Preset } from "../../core/presets";
import { applyAndSave, type PopupPicks } from "../bb/saved-picks";

const DEADLINE_MS = 10_000;
type Sdk = Pick<PluginBrowserBbSdk, "environments" | "projects" | "providers">;

export interface PresetRequest {
  sdk: Sdk;
  composer: Pick<PluginComposerApi, "setSelection">;
  hand: HandPicks;
  /** `hand.asked` when the preset was queued. A newer pick goes before it. */
  asked: number;
  /** What to go back to if the preset fails after a pick in bb's own menu overtook it. */
  start?: { selection: ComposerSelection; picked: Picked };
  popup: PopupPicks | null;
  item: Preset;
  places: Places;
  /** Hears what is to be on once bb changes the project, just before it does. */
  onProjectChange: (next: ComposerSelection) => void;
}

/**
 * Applies a preset around what was picked by hand. A preset that cannot keep every pick
 * changes nothing and says which one stands in its way. One that sees a newer pick puts
 * things back and stops, for the caller to queue it again behind that pick. Never rejects.
 */
export async function applyPreset(request: PresetRequest): Promise<string | null> {
  try {
    if (request.hand.asked !== request.asked) return null;
    // An empty change waits for bb to settle. Until then it shows stand-ins, such as Full
    // Access while a provider loads, and sending those back would make them the user's.
    const current = await request.composer.setSelection({});
    try {
      return await applyAround(request.hand.picked, current, request);
    } catch (reason) {
      if (request.start) await putBack(request.start, current.projectId, request);
      throw reason;
    }
  } catch (reason) {
    if (reason instanceof DOMException && reason.name === "TimeoutError")
      return "BB took too long to answer.";
    return reason instanceof Error ? reason.message : String(reason);
  }
}

async function applyAround(
  picked: Picked,
  current: ComposerSelection,
  request: PresetRequest,
): Promise<string | null> {
  const { composer, hand, item, places, popup, onProjectChange } = request;
  const place = await pickedPlace(picked, current, request);
  const wanted = presetSelection(item, current, places, picked, place);
  if (!wanted) return null;
  const start = request.start ?? { selection: current, picked };
  const { hostId } = placementOf(wanted.environment);
  const moves = hostId && hostId !== placementOf(current.environment).hostId;
  if (moves && picked.model && picked.model === start.selection.model)
    await assertOffered(picked, wanted.projectId, hostId, request);
  if (hand.asked !== request.asked) return null;
  // bb refuses another project while an attachment uploads.
  const missedIn = (applied: ComposerSelection) =>
    !wanted.projectId || wanted.projectId === applied.projectId
      ? lostPick(picked, start.selection, applied, request)
      : refusedSettingMessage(wanted, applied);
  const switches = wanted.projectId !== undefined && wanted.projectId !== current.projectId;
  if (switches) onProjectChange({ ...current, ...wanted });
  const { applied, error } = await applyAndSave(
    composer,
    popup,
    start.selection,
    wanted,
    (applied) =>
      hand.picked === picked &&
      hand.asked === request.asked &&
      !missedIn(applied) &&
      !destinationError(wanted, applied),
  );
  // Picked in bb's own menu meanwhile, so it is on already. The next try starts from it, and
  // goes back to where this one started if it fails.
  if (hand.picked !== picked) {
    request.start = start;
    return null;
  }
  const missed = applied ? missedIn(applied) : error;
  if (!missed && hand.asked === request.asked)
    return error ?? (applied && destinationError(wanted, applied));
  await putBack(start, applied?.projectId, request);
  return missed;
}

/** Puts back what was on before the preset, with what was picked since. */
async function putBack(
  { selection, picked }: NonNullable<PresetRequest["start"]>,
  projectId: string | undefined,
  request: PresetRequest,
) {
  const { composer, hand, item } = request;
  let back = selection;
  if (hand.picked !== picked) {
    const { machine: _, workspace: __, environment: ___, ...values } = hand.picked;
    const own = { ...item, projectId: selection.projectId, environmentProviderId: undefined };
    // Where the project can't run on a machine picked since, it stays where it was.
    const place = await pickedPlace(hand.picked, selection, { ...request, item: own }).catch(
      () => undefined,
    );
    back = { ...selection, ...values, ...(place && { environment: place }) };
  }
  request.start = undefined;
  if (projectId !== back.projectId) request.onProjectChange(back);
  await applySelection(composer, back);
}

/**
 * Where the preset runs when the user picked the place, or undefined when that is the
 * preset's to choose. Throws, before anything changes, when the project can't run there.
 */
async function pickedPlace(
  picked: Picked,
  current: ComposerSelection,
  { sdk, item, places }: PresetRequest,
): Promise<ComposerSelection["environment"]> {
  const { environment } = picked;
  const projectId = item.projectId ?? current.projectId;
  if (!(picked.machine || environment) || !projectId) return undefined;
  if (environment && projectId === current.projectId) return environment;
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const [providers, project, reused] = await Promise.all([
    sdk.environments.listProviders({ projectId, signal }),
    sdk.projects.get({ projectId, signal }),
    environment?.type === "reuse"
      ? sdk.environments.get({ environmentId: environment.environmentId, signal })
      : null,
  ]);
  const machine = picked.machine ?? reused?.hostId;
  if (machine) {
    const choices = environmentChoices(providers, project, machine);
    const providerId = usableProvider(choices, [
      picked.workspace,
      item.environmentProviderId,
      placementOf(current.environment).providerId,
    ]);
    if (providerId) return placementSelection(machine, providerId).environment;
    const name = places.hosts.find(({ id }) => id === machine)?.name ?? "the picked machine";
    const reason = choices[0]?.disabledReason;
    throw new Error(
      reason
        ? `${item.label} can't run on ${name}: ${reason}`
        : `${project.name} isn't checked out on ${name}.`,
    );
  }
  const { providerId } = placementOf(environment);
  const provider = providers.find(({ id }) => id === providerId);
  if (provider?.requires.projectless === (project.kind === "personal")) return environment;
  throw new Error(`${item.label} can't run in ${provider?.displayName ?? "that environment"}.`);
}

/** The first of `wanted` the machine offers, else the environment the machine picker takes. */
function usableProvider(
  choices: readonly EnvironmentChoice[],
  wanted: (string | null | undefined)[],
) {
  const usable = choices.filter(({ disabledReason }) => disabledReason === null);
  const id = wanted.find((id) => usable.some(({ provider }) => provider.id === id)) ?? null;
  return environmentForHost(choices, id)?.id;
}

/** Throws when a machine does not offer the picked model, before bb swaps it for another. */
async function assertOffered(
  { providerId = "", model = "" }: Picked,
  projectId: string | undefined,
  hostId: string,
  { sdk, item, places }: PresetRequest,
) {
  const listed = await sdk.providers
    .models({
      hostId,
      providerId,
      projectId: projectId === "proj_personal" ? undefined : projectId,
      preferCached: true,
      signal: AbortSignal.timeout(DEADLINE_MS),
    })
    // bb's own answer decides once the preset is applied.
    .catch(() => null);
  if (!listed || listed.modelLoadError) return;
  const models = [...listed.models, ...listed.selectedOnlyModels];
  if (!models.some((entry) => entry.model === model || entry.model.endsWith(`/${model}`)))
    throw new Error(notOffered(modelName(providerId, model), item, hostId, places));
}

const modelName = (providerId: string, model: string) =>
  modelLabel(providerId, listedModelName(providerId, model) ?? model);

function notOffered(name: string, item: Preset, hostId: string | null, { hosts }: Places) {
  const host = hosts.find(({ id }) => id === hostId);
  return `${name} isn't available in ${item.label}${host ? ` on ${host.name}` : ""}.`;
}

/** Names the pick the preset would take away, or null. One bb had already dropped is not. */
function lostPick(
  picked: Picked,
  current: ComposerSelection,
  applied: ComposerSelection,
  { item, places }: PresetRequest,
): string | null {
  const { hostId } = placementOf(applied.environment);
  if (picked.machine && picked.machine !== hostId) return "BB kept a different machine.";
  const kept = <K extends keyof ComposerSelection & keyof Picked>(key: K) =>
    !picked[key] || current[key] !== picked[key] || applied[key] === picked[key];
  const { providerId = "", model, permissionMode = "auto" } = current;
  if (!kept("providerId") || !kept("model"))
    return notOffered(
      model ? modelName(providerId, model) : "The picked provider",
      item,
      hostId,
      places,
    );
  if (!kept("permissionMode"))
    return notOffered(
      permissionModeOption(permissionMode)?.label ?? permissionMode,
      item,
      hostId,
      places,
    );
  // A model bb kept keeps its effort and speed too, unless this machine's lacks them.
  return kept("reasoningLevel") && kept("serviceTier")
    ? null
    : refusedSettingMessage(
        { reasoningLevel: picked.reasoningLevel, serviceTier: picked.serviceTier },
        applied,
      );
}
