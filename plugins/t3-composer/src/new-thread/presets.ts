import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import { placementOf } from "../machine-picker/machine-options";
import { z } from "zod";

export const presetSetting = "newThreadPresets";
const lastKey = "t3-composer:last-preset";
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

export function readPresets(value: unknown = localStorage.getItem(lastKey + ":items")) {
  if (typeof value === "string") {
    try {
      return schema.parse(JSON.parse(value));
    } catch {
      /* Keep the picker usable during edits. */
    }
  }
  return defaults;
}
export function remembered(items: Preset[]) {
  return items.find((item) => item.id === localStorage.getItem(lastKey));
}
export function remember(item: Preset, items = defaults) {
  localStorage.setItem(lastKey + ":items", JSON.stringify(items));
  localStorage.setItem(lastKey, item.id);
}

export function presetSelection(
  item: Preset,
  current: ComposerSelection,
  targets: { projects?: readonly { id: string }[]; hosts?: readonly { id: string }[] },
): ComposerSelection {
  const { projectId } = item;
  const previous = placementOf(current.environment);
  const hostId = item.hostId ?? previous.hostId;
  const environmentProviderId = item.environmentProviderId ?? previous.providerId;
  const selection: ComposerSelection = {};
  if (
    projectId &&
    projectId !== "proj_personal" &&
    targets.projects?.every((p) => p.id !== projectId)
  )
    return selection;

  if (projectId) selection.projectId = projectId;
  if (item.environmentProviderId || item.hostId) {
    if (!hostId || !environmentProviderId || targets.hosts?.every((h) => h.id !== hostId))
      return {};
    selection.environment = {
      type: "provider",
      environmentProviderId,
      machine: { type: "existing", hostId },
      inputs: null,
    };
  }
  return {
    ...selection,
    providerId: item.providerId ?? current.providerId,
    model: item.model ?? current.model,
    reasoningLevel: item.reasoningLevel ?? current.reasoningLevel,
    permissionMode: item.permissionMode ?? current.permissionMode,
    serviceTier: current.serviceTier,
  };
}

export function destinationError(requested: ComposerSelection, applied: ComposerSelection) {
  const expected = placementOf(requested.environment);
  const actual = placementOf(applied.environment);
  if (expected.providerId && expected.providerId !== actual.providerId)
    return "BB kept a different environment.";
  if (expected.hostId && expected.hostId !== actual.hostId) return "BB kept a different machine.";
  return null;
}
