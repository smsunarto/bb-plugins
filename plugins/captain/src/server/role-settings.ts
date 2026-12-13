import { z } from "zod";
import type { CommandDeps } from "./commands/deps.ts";
import { presetRung, rungPresetName } from "./ladder.ts";
import { refuseWith } from "./output.ts";
import {
  environmentKindSchema,
  permissionModeSchema,
  resolveRoleDefaults,
  ROLES,
  ROLE_SPECS,
  type Role,
  type RoleSource,
} from "./roles.ts";

const settingsSchema = z.object({
  permissionMode: permissionModeSchema,
  environmentKind: environmentKindSchema,
  machineId: z.string().nullable(),
  baseBranch: z.string().nullable(),
  instructions: z.string(),
});
const savedSchema = z.partialRecord(z.enum(ROLES), settingsSchema);
export type Settings = z.infer<typeof settingsSchema>;
type Saved = z.infer<typeof savedSchema>;
type Deps = Pick<CommandDeps, "store" | "tasks">;

export function readSettings(store: Deps["store"]) {
  const row = store.roleExecution();
  return { ...row, saved: savedSchema.parse(JSON.parse(row.settings)) };
}

/** Local roles take the template slot so checks and launches use the same precedence. */
export function sources(saved: Saved, presets: readonly RoleSource[]): RoleSource[] {
  return [
    ...ROLES.flatMap((role) =>
      saved[role] ? [{ name: ROLE_SPECS[role].label, localRole: role, ...saved[role] }] : [],
    ),
    ...presets,
  ];
}

export async function roleSources({ store, tasks }: Deps) {
  const { saved, importedAt } = readSettings(store);
  return sources(saved, importedAt === null ? await tasks.listPresets() : []);
}

export function settingsFor(role: Role, presets: readonly RoleSource[], rung?: number) {
  return settingsSchema.parse(
    resolveRoleDefaults(role, presets, rung === undefined ? undefined : rungPresetName(role, rung)),
  );
}

/** A global setting cannot represent two different legacy rung configurations. */
export function selectSettings(role: Role, presets: readonly RoleSource[]): Settings {
  const label = ROLE_SPECS[role].label;
  const templates = presets.filter((p) => p.name.toLowerCase() === label.toLowerCase());
  if (templates.length > 1)
    refuseWith("multiple " + label + " templates", "remove duplicate v1 templates and retry");
  if (templates.length === 1) return settingsFor(role, templates);
  let selected: Settings | undefined;
  for (const preset of presets) {
    const rung = presetRung(preset.name);
    if (
      rung === null ||
      rung < 1 ||
      preset.name.toLowerCase() !== rungPresetName(role, rung).toLowerCase()
    )
      continue;
    const candidate = settingsFor(role, [preset], rung);
    if (selected && JSON.stringify(candidate) !== JSON.stringify(selected))
      refuseWith(
        "conflicting legacy " + label + " presets",
        "align the v1 presets or create a " + label + " template and retry",
      );
    selected = candidate;
  }
  return selected ?? settingsFor(role, []);
}
