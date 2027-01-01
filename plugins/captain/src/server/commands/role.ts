import { actingFor } from "../caller.ts";
import { parseCrewMetadata } from "../crew.ts";
import { crewConfiguration, isUndispatched } from "../configure.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { refuseWith, render, type Item } from "../output.ts";
import { readSettings, roleSources, settingsFor } from "../role-settings.ts";
import { ROLES, environmentKindSchema, permissionModeSchema } from "../../core/roles.ts";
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
    summary: "Show the global saved crew settings",
    options: {
      json: JSON_OPTION,
      contract: {
        type: "boolean",
        description: "Recover this crew thread’s instructions without changing its served record",
      },
    },
    async run({ options }, ctx) {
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
      const saved = roleSources(deps);
      return render(
        ROLES.map((role) =>
          row(role, saved.some((s) => s.role === role) ? "saved" : "default", {
            settings: settingsFor(role, saved),
          }),
        ),
        options.json,
      );
    },
  });
}

export function roleSetCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Update global crew settings, starting from the saved role",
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
    run({ options, positionals }) {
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
      const { saved } = readSettings(deps.store);
      const settings = settingsFor(role, [
        {
          role,
          ...settingsFor(role, roleSources(deps)),
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        },
      ]);
      const affectedCaptains = deps.store
        .liveCaptains()
        .map(({ name, threadId }) => ({ name, threadId }));
      if (!options["dry-run"])
        deps.store.saveRoleExecution(JSON.stringify({ ...saved, [role]: settings }));
      return render(
        [row(role, options["dry-run"] ? "preview" : "saved", { settings, affectedCaptains })],
        options.json,
      );
    },
  });
}
