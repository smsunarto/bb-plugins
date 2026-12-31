import { z } from "zod";
import type { CommandDeps } from "./commands/deps.ts";
import {
  environmentKindSchema,
  permissionModeSchema,
  resolveRoleDefaults,
  ROLES,
  type Role,
  type RoleSource,
} from "../core/roles.ts";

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
type Deps = Pick<CommandDeps, "store">;

/** The crew settings saved in Captain; a role with none uses its built-in defaults. */
export function readSettings(store: Deps["store"]) {
  const row = store.roleExecution();
  return { ...row, saved: savedSchema.parse(JSON.parse(row.settings)) };
}

export const sources = (saved: Saved): RoleSource[] =>
  ROLES.flatMap((role) => (saved[role] ? [{ role, ...saved[role] }] : []));

export const roleSources = ({ store }: Deps) => sources(readSettings(store).saved);

export const settingsFor = (role: Role, saved: readonly RoleSource[]) =>
  settingsSchema.parse(resolveRoleDefaults(role, saved));
