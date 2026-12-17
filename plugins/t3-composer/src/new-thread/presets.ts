import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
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
export function remembered(items: Preset[]) {
  return items.find((item) => item.id === localStorage.getItem(lastKey));
}
export function remember(item: Preset) {
  localStorage.setItem(lastKey, item.id);
}

export function presetSelection(
  item: Preset,
  current: ComposerSelection,
  targets: { projects: string[]; hosts: string[] },
): ComposerSelection {
  const { projectId, hostId, environmentProviderId } = item;
  const selection: ComposerSelection = {};
  if (projectId && projectId !== "proj_personal" && !targets.projects.includes(projectId))
    return selection;
  if (hostId && !targets.hosts.includes(hostId)) return selection;
  if (projectId) selection.projectId = projectId;
  if (environmentProviderId && hostId)
    selection.environment = {
      type: "provider",
      environmentProviderId,
      machine: { type: "existing", hostId },
      inputs: null,
    };
  for (const key of [
    "providerId",
    "model",
    "reasoningLevel",
    "permissionMode",
    "serviceTier",
  ] as const) {
    const value = key === "serviceTier" ? current[key] : (item[key] ?? current[key]);
    if (value) Object.assign(selection, { [key]: value });
  }
  return selection;
}
