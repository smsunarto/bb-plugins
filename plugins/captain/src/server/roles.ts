import type { TasksPreset } from "./tasks-client.ts";

/**
 * A role is one row: its execution defaults, its contract file, and the skills
 * its threads get. Every role fact lives here, so adding a role is one entry.
 */

export const ROLES = ["implement", "review", "ship", "dream"] as const;
export type Role = (typeof ROLES)[number];

/** Roles Captain spawns itself and marks with `pluginMetadata { role }`. */
export const METADATA_ROLES: ReadonlySet<Role> = new Set(["ship", "dream"]);

export type PermissionMode = "accept-edits" | "auto" | "full";
export type EnvironmentKind = "project-default" | "new-worktree";

/** Execution defaults a dispatchable role uses when spawning a crew thread. */
export type PresetSpec = {
  name: string;
  providerId: string;
  modelId: string;
  reasoningLevel: string;
  permissionMode: PermissionMode;
  environmentKind: EnvironmentKind;
};

/**
 * Resolved execution settings for one role/rung spawn: permission mode,
 * workspace kind, optional pinned machine/base branch, and optional preset
 * instructions. Comes from `ROLE_SPECS` overlaid with any user-edited Tasks
 * role preset (`Implement`, `Review`) or legacy rung preset.
 */
export type RoleExecutionDefaults = {
  presetName: string;
  permissionMode: PermissionMode;
  environmentKind: EnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string;
};

const PERMISSION_MODES: ReadonlySet<string> = new Set<PermissionMode>([
  "accept-edits",
  "auto",
  "full",
]);
const ENVIRONMENT_KINDS: ReadonlySet<string> = new Set<EnvironmentKind>([
  "project-default",
  "new-worktree",
]);

function isPermissionMode(value: string | undefined): value is PermissionMode {
  return value !== undefined && PERMISSION_MODES.has(value);
}

function isEnvironmentKind(value: string | undefined): value is EnvironmentKind {
  return value !== undefined && ENVIRONMENT_KINDS.has(value);
}

function nonBlank(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Resolve a role's execution defaults from `ROLE_SPECS`, overlaid with any
 * matching Tasks role preset (`Implement`, `Review`) so user edits to machine,
 * permission mode, workspace kind, base branch, or instructions keep taking
 * effect. When the template row is absent, a legacy `Captain <Role> · N` row
 * is used as a whole; fields are never mixed between the two, and blank
 * strings normalize to `null`.
 */
export function resolveRoleDefaults(
  role: Role,
  presets: readonly TasksPreset[] | null,
  rungPreset?: string,
): RoleExecutionDefaults {
  const spec = ROLE_SPECS[role].preset;
  if (spec === null) throw new Error(`${role} has no execution defaults`);
  const find = (name: string) =>
    presets?.find((preset) => preset.name.toLowerCase() === name.toLowerCase());
  const template = find(spec.name);
  const source = template ?? (rungPreset === undefined ? undefined : find(rungPreset));
  const permissionMode = isPermissionMode(source?.permissionMode)
    ? source.permissionMode
    : spec.permissionMode;
  const environmentKind = isEnvironmentKind(source?.environmentKind)
    ? source.environmentKind
    : spec.environmentKind;
  return {
    presetName: spec.name,
    permissionMode,
    environmentKind,
    baseBranch: nonBlank(source?.baseBranch),
    machineId: nonBlank(source?.machineId),
    instructions: source?.instructions?.trim() ?? "",
  };
}

type RoleSpec = {
  label: string;
  /** `instructions/<contract>.md`, or null while the role's phase has not shipped. */
  contract: string | null;
  skills: readonly string[];
  /** Created by `bb captain new` when missing; null for roles Captain spawns itself. */
  preset: PresetSpec | null;
};

const CLAUDE_CODE = "claude-code";

// Model ids are unverified against the live claude-code catalog; Tasks accepts any
// string, so a wrong id surfaces only at dispatch (build step 3a).
export const ROLE_SPECS: Readonly<Record<Role, RoleSpec>> = {
  implement: {
    label: "Implement",
    contract: "roles/implement",
    skills: [],
    preset: {
      name: "Implement",
      providerId: CLAUDE_CODE,
      modelId: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "full",
      environmentKind: "new-worktree",
    },
  },
  review: {
    label: "Review",
    contract: "roles/review",
    skills: ["captain-review-lenses"],
    // Claude Code, because Review runs its lenses as subagents.
    preset: {
      name: "Review",
      providerId: CLAUDE_CODE,
      modelId: "claude-fable-5-2",
      reasoningLevel: "high",
      permissionMode: "full",
      environmentKind: "new-worktree",
    },
  },
  ship: { label: "Ship", contract: null, skills: [], preset: null },
  dream: { label: "Dream", contract: null, skills: [], preset: null },
};

/** Skills a Captain thread reads on demand. */
export const CAPTAIN_SKILLS: readonly string[] = [
  "captain-brief",
  "captain-review-loop",
  "captain-routines",
  "captain-ship",
];

/** A role Captain starts through Tasks' dispatch: it has a preset. */
export function isDispatchable(role: Role): boolean {
  return ROLE_SPECS[role].preset !== null;
}

/**
 * The role a Tasks preset name stands for: one of the roles' shared presets,
 * or a Captain-owned ladder rung of one, such as `Captain Review · 2`.
 */
export function roleOfPreset(presetName: string): Role | null {
  const wanted = presetName
    .trim()
    .replace(/^Captain /u, "")
    .replace(/ · \d+$/u, "")
    .toLowerCase();
  return ROLES.find((role) => ROLE_SPECS[role].preset?.name.toLowerCase() === wanted) ?? null;
}

/**
 * The owned verdict fields Captain defines in Tasks, one per verdict-writing
 * role. `defineField` at startup and `bb captain verdict` both read this table.
 * Triage is a field before it is a dispatchable role (Phase 5).
 */
export const VERDICT_FIELDS = {
  review: ["findings", "passed", "skipped"],
  triage: ["reproduced", "not-reproduced", "needs-info", "duplicate", "skipped"],
} as const satisfies Record<string, readonly string[]>;
export type VerdictField = keyof typeof VERDICT_FIELDS;

export function parseVerdictField(value: string): VerdictField | null {
  const lower = value.trim().toLowerCase();
  return Object.hasOwn(VERDICT_FIELDS, lower) ? (lower as VerdictField) : null;
}

/** Review verdicts that make a task ready to ship. */
export type ShipVerdict = "passed" | "skipped";
export const SHIP_READY_REVIEWS: ReadonlySet<string> = new Set<ShipVerdict>(["passed", "skipped"]);

export function isShipVerdict(value: string): value is ShipVerdict {
  return SHIP_READY_REVIEWS.has(value);
}

/** Parse a role name from the CLI or metadata, case-insensitively. */
export function parseRole(value: unknown): Role | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (lower === "merge") return "ship";
  return (ROLES as readonly string[]).includes(lower) ? (lower as Role) : null;
}

/** Parse `--role` values for dispatch/adoption, collecting any refusal blockers. */
export function parseDispatchRoles(roleNames: readonly string[]): {
  roles: Role[];
  blockers: { reason: string; fix: string }[];
} {
  const roles: Role[] = [];
  const blockers: { reason: string; fix: string }[] = [];
  for (const name of roleNames) {
    const role = parseRole(name);
    if (name.trim().toLowerCase() === "plan") {
      // Plan was retired: Implement plans its own work before building.
      blockers.push({
        reason: "the Plan role is gone; Implement plans before it builds",
        fix: 'pass --role Implement; for research or design only, say "no code" in the brief',
      });
    } else if (role === null || !isDispatchable(role)) {
      blockers.push({
        reason:
          role === null
            ? `no role ${JSON.stringify(name.trim())}`
            : `${ROLE_SPECS[role].label} is not started through dispatch in this version`,
        fix: "pass --role Implement or Review",
      });
    } else if (!roles.includes(role)) {
      roles.push(role);
    }
  }
  if (roles.includes("implement") && roles.includes("review")) {
    blockers.push({
      reason: "Review needs an Implement thread, which does not exist until its dispatch returns",
      fix: "dispatch --role Implement first, then --role Review",
    });
  }
  return { roles, blockers };
}

export const V1_PRESETS: readonly PresetSpec[] = ROLES.flatMap((role) => {
  const preset = ROLE_SPECS[role].preset;
  return preset === null ? [] : [preset];
});
