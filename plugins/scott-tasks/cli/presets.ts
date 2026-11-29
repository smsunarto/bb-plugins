import { cliCommand } from "@get-bb/plugin-sdk";
import { PRESET_PERMISSION_MODES, type Preset } from "../shared/contract";
import { detail, table } from "./format";
import {
  CliError,
  JSON_OPTION,
  groupCommand,
  guard,
  listPresets,
  resolveMachineId,
  resolvePreset,
  type CliDeps,
} from "./shared";

const PRESET_ENVIRONMENTS = ["project-default", "worktree"] as const;

const PRESET_POSITIONAL = {
  name: "name-or-id",
  description: "Preset name (case-insensitive) or its ULID",
  required: true,
} as const;

const PRESET_BASE_OPTIONS = {
  provider: {
    type: "string",
    placeholder: "id",
    description: "Provider id such as codex or claude-code",
  },
  model: {
    type: "string",
    placeholder: "id",
    description: "Model id as the provider spells it",
  },
  reasoning: {
    type: "string",
    placeholder: "level",
    description: "Reasoning level id the model lists",
  },
  permission: {
    type: "enum",
    values: PRESET_PERMISSION_MODES,
    description: "Permission mode for the dispatched thread",
  },
} as const;

const PRESET_OPTIONAL_OPTIONS = {
  "service-tier": {
    type: "string",
    placeholder: "tier",
    description: "Service tier id the provider lists for the model, such as default or fast",
  },
  "clear-service-tier": {
    type: "boolean",
    description: "Leave the preset without a service tier",
  },
  "base-branch": {
    type: "string",
    placeholder: "branch",
    description: "Branch new worktrees start from",
  },
  machine: {
    type: "string",
    placeholder: "id-or-name",
    description:
      "Enrolled machine that hosts the worktree; defaults to the linked bb project's default machine",
  },
  instructions: {
    type: "string",
    placeholder: "text",
    description: "Extra instructions prepended to every dispatch",
  },
  json: JSON_OPTION,
} as const;

function presetEnvironmentLabel(preset: Preset): string {
  return preset.environmentKind === "new-worktree" ? "worktree" : "project-default";
}

function presetEnvironmentKind(
  value: (typeof PRESET_ENVIRONMENTS)[number] | undefined,
  fallback: Preset["environmentKind"],
): Preset["environmentKind"] {
  if (value === undefined) return fallback;
  return value === "worktree" ? "new-worktree" : "project-default";
}

function presetServiceTier(
  value: string | undefined,
  clear: boolean | undefined,
): string | null | undefined {
  if (clear && value !== undefined) {
    throw new CliError("Cannot combine --service-tier and --clear-service-tier.");
  }
  // Older docs cleared the tier with "none"; bb rejects it as a tier only at dispatch.
  if (value?.trim().toLowerCase() === "none") {
    throw new CliError('"none" is not a service tier. Use --clear-service-tier to remove it.');
  }
  if (clear) return null;
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new CliError("serviceTier: must not be blank");
  return trimmed;
}

function validatePresetTargetOptions(input: {
  environmentKind: Preset["environmentKind"];
  baseBranch: string | undefined;
  machine: string | undefined;
}): void {
  if (input.environmentKind === "new-worktree") return;
  if (input.baseBranch !== undefined) {
    throw new CliError("--base-branch requires --environment worktree");
  }
  if (input.machine !== undefined) {
    throw new CliError("--machine requires --environment worktree");
  }
}

export function presetCommands({ domain }: CliDeps) {
  return {
    preset: groupCommand("preset", "List, show, create, update, or delete dispatch presets", [
      ["list", "List dispatch presets"],
      ["show", "Show one preset"],
      ["create", "Create a preset"],
      ["update", "Update a preset"],
      ["delete", "Delete a preset"],
    ]),
    "preset list": cliCommand({
      summary: "List dispatch presets",
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const presets = await listPresets(domain);
          return input.options.json
            ? JSON.stringify({ presets })
            : table(
                [
                  "NAME",
                  "PROVIDER",
                  "MODEL",
                  "REASONING",
                  "SERVICE TIER",
                  "PERMISSION",
                  "ENVIRONMENT",
                  "BASE BRANCH",
                  "MACHINE",
                  "BUILTIN",
                  "ID",
                ],
                presets.map((preset) => [
                  preset.name,
                  preset.providerId,
                  preset.modelId,
                  preset.reasoningLevel,
                  preset.serviceTier ?? "-",
                  preset.permissionMode,
                  presetEnvironmentLabel(preset),
                  preset.baseBranch ?? "-",
                  preset.machineId ?? "-",
                  preset.builtin ? "yes" : "no",
                  preset.id,
                ]),
                "No presets.",
              );
        });
      },
    }),
    "preset show": cliCommand({
      summary: "Show one dispatch preset",
      positionals: [PRESET_POSITIONAL],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const preset = resolvePreset(await listPresets(domain), input.positionals["name-or-id"]);
          return input.options.json
            ? JSON.stringify({ preset })
            : detail([
                ["Name", preset.name],
                ["Provider", preset.providerId],
                ["Model", preset.modelId],
                ["Reasoning", preset.reasoningLevel],
                ["Service tier", preset.serviceTier ?? "-"],
                ["Permission", preset.permissionMode],
                ["Environment", presetEnvironmentLabel(preset)],
                ["Base branch", preset.baseBranch ?? "-"],
                ["Machine", preset.machineId ?? "-"],
                ["Instructions", preset.instructions || "-"],
                ["Built in", preset.builtin ? "yes" : "no"],
                ["ID", preset.id],
              ]);
        });
      },
    }),
    "preset create": cliCommand({
      summary: "Create a dispatch preset",
      options: {
        name: {
          type: "string",
          required: true,
          description: "Preset name shown in dispatch menus",
        },
        provider: { ...PRESET_BASE_OPTIONS.provider, required: true },
        model: { ...PRESET_BASE_OPTIONS.model, required: true },
        reasoning: { ...PRESET_BASE_OPTIONS.reasoning, required: true },
        permission: { ...PRESET_BASE_OPTIONS.permission, required: true },
        environment: {
          type: "enum",
          values: PRESET_ENVIRONMENTS,
          default: "project-default",
          description: "Where the thread runs; --base-branch and --machine require worktree",
        },
        ...PRESET_OPTIONAL_OPTIONS,
      },
      run(input) {
        return guard(async () => {
          const environmentKind = presetEnvironmentKind(
            input.options.environment,
            "project-default",
          );
          const baseBranch = input.options["base-branch"];
          const machine = input.options.machine;
          validatePresetTargetOptions({ environmentKind, baseBranch, machine });
          const result = await domain.createPreset({
            name: input.options.name,
            providerId: input.options.provider,
            modelId: input.options.model,
            reasoningLevel: input.options.reasoning,
            serviceTier:
              presetServiceTier(
                input.options["service-tier"],
                input.options["clear-service-tier"],
              ) ?? null,
            permissionMode: input.options.permission,
            environmentKind,
            baseBranch: baseBranch ?? null,
            machineId: machine === undefined ? null : await resolveMachineId(domain, machine),
            instructions: input.options.instructions ?? "",
          });
          return input.options.json
            ? JSON.stringify(result)
            : `Created preset ${result.preset.name}  ${result.preset.id}`;
        });
      },
    }),
    "preset update": cliCommand({
      summary: "Update a dispatch preset",
      positionals: [PRESET_POSITIONAL],
      options: {
        name: { type: "string", description: "New preset name" },
        ...PRESET_BASE_OPTIONS,
        environment: {
          type: "enum",
          values: PRESET_ENVIRONMENTS,
          description:
            "Where the thread runs; switching to project-default clears --base-branch and --machine",
        },
        ...PRESET_OPTIONAL_OPTIONS,
      },
      run(input) {
        return guard(async () => {
          const preset = resolvePreset(await listPresets(domain), input.positionals["name-or-id"]);
          const environmentOption = input.options.environment;
          const environmentKind = presetEnvironmentKind(environmentOption, preset.environmentKind);
          const baseBranch = input.options["base-branch"];
          const machine = input.options.machine;
          validatePresetTargetOptions({ environmentKind, baseBranch, machine });
          const serviceTier = presetServiceTier(
            input.options["service-tier"],
            input.options["clear-service-tier"],
          );
          const changes = {
            name: input.options.name,
            providerId: input.options.provider,
            modelId: input.options.model,
            reasoningLevel: input.options.reasoning,
            serviceTier,
            permissionMode: input.options.permission,
            environmentKind: environmentOption === undefined ? undefined : environmentKind,
            baseBranch:
              environmentOption !== undefined && environmentKind === "project-default"
                ? null
                : baseBranch,
            machineId:
              environmentOption !== undefined && environmentKind === "project-default"
                ? null
                : machine === undefined
                  ? undefined
                  : await resolveMachineId(domain, machine),
            instructions: input.options.instructions,
          };
          if (Object.values(changes).every((value) => value === undefined)) {
            throw new CliError("at least one preset field must be updated", { code: "no_changes" });
          }
          const result = await domain.updatePreset({ presetId: preset.id, ...changes });
          return input.options.json
            ? JSON.stringify(result)
            : `Updated preset ${result.preset.name}  ${result.preset.id}`;
        });
      },
    }),
    "preset delete": cliCommand({
      summary: "Delete a dispatch preset",
      positionals: [PRESET_POSITIONAL],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const preset = resolvePreset(await listPresets(domain), input.positionals["name-or-id"]);
          const result = await domain.deletePreset({ presetId: preset.id });
          return input.options.json
            ? JSON.stringify({ ...result, preset })
            : `Deleted preset ${preset.name}`;
        });
      },
    }),
  };
}
