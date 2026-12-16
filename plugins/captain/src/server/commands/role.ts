import { actingFor } from "../caller.ts";
import { parseCrewMetadata } from "../crew.ts";
import { crewConfiguration, isUndispatched } from "../configure.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { roleLadder } from "../ladder.ts";
import { refuseWith, render, type Item } from "../output.ts";
import { readSettings, selectSettings, settingsFor, sources } from "../role-settings.ts";
import { ROLES, environmentKindSchema, permissionModeSchema, type RoleSource } from "../roles.ts";
import { JSON_OPTION, type CommandDeps } from "./deps.ts";

function row(id: string, state: string, data: NonNullable<Item["data"]>): Item {
  return { id, state, ok: true, data, detail: JSON.stringify(data) };
}

async function recoveryRole(deps: CommandDeps, id: string, captainId: string) {
  // A late spawn can have its stamp before dispatch has written the role row.
  const meta = deps.store.hasCrewRow(id)
    ? null
    : await deps.bb.sdk.threads
        .getPluginMetadata({ threadId: id })
        .catch(() => refuseWith("Cannot read crew metadata", "retry after dispatch"));
  // Recheck after the remote read. A moved or retired row also overrides metadata.
  if (deps.store.hasCrewRow(id)) {
    const row = deps.store.crewRole(id);
    return row?.captainId === captainId ? row.role : null;
  }
  if (!meta || isUndispatched(meta)) return null;
  const stamp = parseCrewMetadata(meta);
  return stamp?.captainId === captainId ? stamp.role : null;
}

export function roleShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Show global saved crew settings and v1 import status",
    options: {
      json: JSON_OPTION,
      contract: {
        type: "boolean",
        description: "Recover this crew thread’s instructions without changing its served record",
      },
    },
    async run({ options }, ctx) {
      const { store } = deps;
      if (options.contract) {
        const id = ctx.threadId;
        if (!id)
          refuseWith(
            "Missing crew thread",
            "run bb captain role show --contract inside the dispatched crew thread",
          );
        const { captain, crew, crewProjectId } = await actingFor(deps, ctx, { crew: true });
        const role = crew ? await recoveryRole(deps, id, captain.threadId) : null;
        if (!role)
          refuseWith(
            "Missing crew role",
            "retry after dispatch or ask your Captain to confirm your role",
          );
        if (!crewProjectId)
          refuseWith("Missing crew project", "check the dispatched thread's project and retry");
        const config = crewConfiguration({ kind: "crew", captain, role }, crewProjectId, deps);
        return {
          exitCode: 0,
          stdout: (options.json ? JSON.stringify(config) : config.instructions) + "\n",
        };
      }
      const { saved, importedAt } = readSettings(store);
      return render(
        ROLES.map((role) =>
          row(role, importedAt === null ? "pre-import" : "imported", {
            settings: saved[role] ?? null,
            importedAt,
          }),
        ),
        options.json,
      );
    },
  });
}

export function roleSetCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Update global crew settings, starting from the saved or v1 role",
    positionals: [{ name: "role", required: true, description: "Implement or Review" }],
    options: {
      "dry-run": { type: "boolean", description: "Preview shared changes and affected Captains" },
      "permission-mode": { type: "string", description: "accept-edits, auto or full" },
      "environment-kind": { type: "string", description: "project-default or new-worktree" },
      "machine-id": { type: "string", description: "Pinned machine, blank to clear" },
      "base-branch": { type: "string", description: "Base branch, blank to clear" },
      instructions: { type: "string", description: "Crew instructions, blank to clear" },
      json: JSON_OPTION,
    },
    async run({ options, positionals }) {
      const role = ROLES.find((r) => r === positionals.role.toLowerCase());
      if (!role) refuseWith("unknown role", "use implement or review");
      const patch = {
        permissionMode: options["permission-mode"],
        environmentKind: options["environment-kind"],
        machineId: options["machine-id"],
        baseBranch: options["base-branch"],
        instructions: options.instructions,
      };
      if (Object.values(patch).every((v) => v === undefined))
        refuseWith("no setting supplied", "pass at least one role setting");
      if (
        patch.permissionMode !== undefined &&
        !permissionModeSchema.safeParse(patch.permissionMode).success
      )
        refuseWith("invalid permission mode", "use auto, full or accept-edits");
      if (
        patch.environmentKind !== undefined &&
        !environmentKindSchema.safeParse(patch.environmentKind).success
      )
        refuseWith("invalid environment kind", "use new-worktree or project-default");
      const initial = readSettings(deps.store);
      const { saved, importedAt, snapshot } = initial;
      const base = saved[role] ?? selectSettings(role, await readV1(deps));
      const settings = settingsFor(role, [
        {
          name: role,
          ...base,
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        },
      ]);
      checkUnchanged(deps, initial);
      const affectedCaptains = deps.store
        .liveCaptains()
        .map(({ name, threadId }) => ({ name, threadId }));
      if (!options["dry-run"])
        deps.store.saveRoleExecution(
          JSON.stringify({ ...saved, [role]: settings }),
          importedAt,
          snapshot,
        );
      return render(
        [row(role, options["dry-run"] ? "preview" : "saved", { settings, affectedCaptains })],
        options.json,
      );
    },
  });
}

async function readV1(deps: CommandDeps): Promise<RoleSource[]> {
  let presets;
  try {
    presets = await deps.tasks.listPresets();
  } catch (error) {
    refuseWith(String(error), "restore v1 Tasks connectivity and retry");
  }
  return presets;
}

// Never overwrite a concurrent role edit or import while waiting on Tasks.
function checkUnchanged(deps: CommandDeps, before: ReturnType<typeof readSettings>) {
  const current = deps.store.roleExecution();
  if (before.settings !== current.settings || before.importedAt !== current.importedAt)
    refuseWith("role settings changed during the v1 read", "retry with current settings");
}

export function roleImportCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Import global crew settings from v1 Tasks once",
    options: {
      "dry-run": { type: "boolean", description: "Compare each Captain and rung without saving" },
      json: JSON_OPTION,
    },
    async run({ options }) {
      const { store } = deps;
      const initial = readSettings(store);
      const { saved, settings, importedAt } = initial;
      const presets = importedAt === null ? await readV1(deps) : [];
      checkUnchanged(deps, initial);
      const previous = sources(saved, presets);
      const next = { ...saved };
      const items: Item[] = [];
      const captains = store.allCaptains().map((c) => c.threadId);
      const preview = options["dry-run"];
      const state = importedAt !== null ? "already imported" : preview ? "preview" : "imported";
      for (const role of ROLES) {
        const after = saved[role] ?? selectSettings(role, presets);
        next[role] = after;
        for (const [index, spec] of roleLadder(store, role).rungs.entries()) {
          const rung = index + 1;
          const before = settingsFor(role, previous, rung);
          for (const captain of captains.length ? captains : [null]) {
            items.push(
              row(captain ?? "global", state, { captain, role, rung, spec, before, after }),
            );
          }
        }
      }
      if (importedAt === null && !preview)
        store.saveRoleExecution(JSON.stringify(next), deps.now(), settings);
      return render(items, options.json);
    },
  });
}

export function roleRollbackCommand({ store }: CommandDeps) {
  return cliCommand({
    summary: "Restore settings from before import, discarding later edits and resuming v1 reads",
    options: {
      "dry-run": { type: "boolean", description: "Preview affected Captains" },
      json: JSON_OPTION,
    },
    run({ options }) {
      const { snapshot } = store.roleExecution();
      if (snapshot === null) refuseWith("no import to roll back", "inspect role show");
      if (!options["dry-run"]) store.saveRoleExecution(snapshot, null, null);
      return render(
        [
          row("global", options["dry-run"] ? "preview" : "rolled back", {
            affectedCaptains: store
              .liveCaptains()
              .map(({ name, threadId }) => ({ name, threadId })),
          }),
        ],
        options.json,
      );
    },
  });
}
