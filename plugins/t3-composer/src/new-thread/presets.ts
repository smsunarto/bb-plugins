import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import { refusedSettingMessage } from "../composer-settings/apply-selection";
import { placementOf, placementSelection } from "../machine-picker/machine-options";
import type { Picked } from "./pick-by-hand";
import { z } from "zod";

export const presetSetting = "newThreadPresets";
const schema = z
  .array(
    z.object({
      id: z.string().min(1),
      label: z.string().trim().min(1),
      icon: z.string().min(1),
      projectId: z.string().optional(),
      hostId: z.string().optional(),
      environmentProviderId: z.string().optional(),
      providerId: z.string().optional(),
      model: z.string().optional(),
      reasoningLevel: z.string().optional(),
      permissionMode: z.enum(["auto", "full", "accept-edits"]).optional(),
    }),
  )
  .length(3)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);
export type Preset = z.infer<typeof schema>[number];
const hostId = "host_7uiv6ynd3f";
export const defaults: Preset[] = [
  {
    id: "code",
    label: "Code",
    icon: "Code",
    projectId: "proj_b25re9h8d7",
    hostId,
    environmentProviderId: "project-checkout",
  },
  {
    id: "chat",
    label: "Chat",
    icon: "MessageSquare",
    projectId: "proj_personal",
    hostId,
    environmentProviderId: "personal-workspace",
  },
  {
    id: "dotfiles",
    label: "Dotfiles",
    icon: "Settings",
    projectId: "proj_dhxdkz286e",
    hostId,
    environmentProviderId: "project-checkout",
  },
];

export function readPresets(value: unknown) {
  if (typeof value === "string") {
    try {
      return schema.parse(JSON.parse(value));
    } catch {
      /* Keep the picker usable during edits. */
    }
  }
  return defaults;
}
/**
 * What a preset asks for: each value the user picked by hand, else the preset's, else the
 * current one. `place` is where it runs when the user picked that. Null when its project or
 * machine is gone.
 */
export function presetSelection(
  item: Preset,
  current: ComposerSelection,
  targets: { projects: readonly { id: string }[]; hosts: readonly { id: string }[] },
  picked: Picked = {},
  place?: ComposerSelection["environment"],
): ComposerSelection | null {
  const { projectId } = item;
  if (
    projectId &&
    projectId !== "proj_personal" &&
    targets.projects.every((p) => p.id !== projectId)
  )
    return null;
  const previous = placementOf(current.environment);
  const hostId = item.hostId ?? previous.hostId;
  const environmentProviderId = item.environmentProviderId ?? previous.providerId;
  let environment = place;
  if (!place && (item.environmentProviderId || item.hostId)) {
    if (!hostId || !environmentProviderId || targets.hosts.every((h) => h.id !== hostId))
      return null;
    environment = placementSelection(hostId, environmentProviderId).environment;
  }
  const selection = presetExecution(item, current, picked);
  if (projectId) selection.projectId = projectId;
  const next = placementOf(environment);
  // Sent again, the same place would lose its inputs, such as a picked branch.
  const same =
    (!projectId || projectId === current.projectId) &&
    next.hostId === previous.hostId &&
    next.providerId === previous.providerId;
  if (environment && !same) selection.environment = environment;
  return selection;
}

function presetExecution(
  item: Preset,
  current: ComposerSelection,
  picked: Picked,
): ComposerSelection {
  const providerId = picked.providerId ?? item.providerId ?? current.providerId;
  // A model belongs to its provider, so the preset's does not follow another one.
  const fits = !item.providerId || item.providerId === providerId;
  const changedProvider = providerId !== current.providerId;
  const model =
    picked.model ??
    (fits ? item.model : undefined) ??
    (changedProvider ? undefined : current.model);
  const changedModel = changedProvider || model !== current.model;
  return {
    providerId,
    model,
    reasoningLevel:
      picked.reasoningLevel ??
      item.reasoningLevel ??
      (changedModel ? undefined : current.reasoningLevel),
    permissionMode: picked.permissionMode ?? item.permissionMode ?? current.permissionMode,
    serviceTier: picked.serviceTier ?? (changedModel ? undefined : current.serviceTier),
  };
}

/** The preset to show as chosen: the one clicked, else one whose project is on. */
export function chosenPreset(
  items: readonly Preset[],
  clicked: string | null,
  selection: ComposerSelection | null,
): Preset | undefined {
  if (!selection) return undefined;
  const holds = (item: Preset) =>
    !refusedSettingMessage(item, selection) && !destinationError(placeOf(item), selection);
  // A preset without a project is on while all it sets holds.
  const on = items.filter((item) =>
    item.projectId ? item.projectId === selection.projectId : item.id === clicked && holds(item),
  );
  return on.find((item) => item.id === clicked) ?? on.find(holds) ?? on[0];
}

function placeOf({ hostId, environmentProviderId }: Preset): ComposerSelection {
  return hostId && environmentProviderId ? placementSelection(hostId, environmentProviderId) : {};
}

export function destinationError(requested: ComposerSelection, applied: ComposerSelection) {
  const expected = placementOf(requested.environment);
  const actual = placementOf(applied.environment);
  if (expected.providerId && expected.providerId !== actual.providerId)
    return "BB kept a different environment.";
  if (expected.hostId && expected.hostId !== actual.hostId) return "BB kept a different machine.";
  return null;
}
