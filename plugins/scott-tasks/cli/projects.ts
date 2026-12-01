import { cliCommand } from "@get-bb/plugin-sdk";
import { updateProject } from "../api";
import type { Folder, Project } from "../shared/contract";
import { detail, table } from "./format";
import { allocatePrefix } from "./prefix";
import {
  ACCENT_COLOR_HELP,
  CliError,
  DEFAULT_PROJECT_COLOR,
  JSON_OPTION,
  groupCommand,
  guard,
  listProjects,
  normalizePrefix,
  resolveFolder,
  resolveProject,
  type CliDeps,
} from "./shared";

function derivePrefix(name: string, projects: readonly Project[]): string {
  let base = name.toUpperCase().replace(/[^A-Z0-9]/gu, "");
  if (!base || !/^[A-Z]/u.test(base)) base = `P${base}`;
  base = base.slice(0, 10);
  const prefix = allocatePrefix(base, new Set(projects.map((project) => project.prefix)));
  if (prefix === null) {
    throw new CliError(`could not derive a unique prefix from ${name}`);
  }
  return prefix;
}

function projectTable(projects: readonly Project[], folders: readonly Folder[]) {
  const folderNames = new Map(folders.map((folder) => [folder.id, folder.name]));
  return table(
    ["PREFIX", "NAME", "FOLDER", "BB PROJECT", "ID"],
    projects.map((project) => [
      project.prefix,
      project.name,
      project.folderId ? (folderNames.get(project.folderId) ?? project.folderId) : "-",
      project.linkedBbProjectId ?? "-",
      project.id,
    ]),
    "No projects.",
  );
}

export function projectCommands({ bb, store, domain }: CliDeps) {
  return {
    project: groupCommand("project", "Create, list, show, or update tracker projects", [
      ["create", "Create a tracker project"],
      ["list", "List tracker projects"],
      ["show", "Show one tracker project"],
      ["update", "Rename, recolor, refile, or relink a project"],
    ]),
    "project create": cliCommand({
      summary: "Create a tracker project",
      options: {
        name: {
          type: "string",
          required: true,
          description: "Human-readable project name",
        },
        prefix: {
          type: "string",
          placeholder: "PREFIX",
          description:
            "Task key prefix: uppercase letters and digits, starts with a letter, at most 10 characters (derived from --name when omitted)",
        },
        folder: {
          type: "string",
          placeholder: "id-or-name",
          description: "Folder that holds the project",
        },
        "link-bb-project": {
          type: "string",
          placeholder: "proj_id",
          aliases: ["bb-project", "link-project"],
          description: "bb project id (proj_...) whose threads track this tracker project",
        },
        color: {
          type: "string",
          default: DEFAULT_PROJECT_COLOR,
          description: `Accent color: ${ACCENT_COLOR_HELP}`,
        },
        json: JSON_OPTION,
      },
      unexpectedPositionalHint: "the project name belongs in --name <name>.",
      run(input) {
        return guard(async () => {
          const name = input.options.name;
          const projects = await listProjects(domain);
          const folderAddress = input.options.folder;
          const folder = folderAddress ? await resolveFolder(domain, folderAddress) : undefined;
          const result = await domain.createProject({
            name,
            prefix: input.options.prefix
              ? normalizePrefix(input.options.prefix)
              : derivePrefix(name, projects),
            color: input.options.color,
            folderId: folder?.id ?? null,
            linkedBbProjectId: input.options["link-bb-project"] ?? null,
          });
          return input.options.json
            ? JSON.stringify(result)
            : `Created project ${result.project.prefix}  ${result.project.name}`;
        });
      },
    }),
    "project list": cliCommand({
      summary: "List tracker projects",
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const projects = await listProjects(domain);
          const { folders } = await domain.listFolders(null);
          return input.options.json
            ? JSON.stringify({ projects })
            : projectTable(projects, folders);
        });
      },
    }),
    "project show": cliCommand({
      summary: "Show one tracker project",
      positionals: [
        {
          name: "prefix-or-id",
          description: "Tracker project prefix such as ABC, or its ULID",
          required: true,
        },
      ],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const project = await resolveProject(domain, input.positionals["prefix-or-id"]);
          const folder = project.folderId ? await resolveFolder(domain, project.folderId) : null;
          if (input.options.json) {
            return JSON.stringify({ project, folder });
          }
          return detail([
            ["Project", `${project.prefix} — ${project.name}`],
            ["ID", project.id],
            ["Color", project.color],
            ["Folder", folder?.name ?? "-"],
            ["BB project", project.linkedBbProjectId ?? "-"],
            ["Next task", `${project.prefix}-${project.nextTaskNumber}`],
            ["Created", project.createdAt],
          ]);
        });
      },
    }),
    "project update": cliCommand({
      summary: "Rename, recolor, refile, or relink a tracker project",
      positionals: [
        {
          name: "prefix-or-id",
          description: "Tracker project prefix such as ABC, or its ULID",
          required: true,
        },
      ],
      options: {
        name: { type: "string", description: "New project name" },
        color: { type: "string", description: `New accent color: ${ACCENT_COLOR_HELP}` },
        folder: {
          type: "string",
          placeholder: "id-or-name",
          description: "Folder that holds the project",
        },
        "no-folder": {
          type: "boolean",
          description: "Move the project to the top level",
        },
        "link-bb-project": {
          type: "string",
          placeholder: "proj_id",
          aliases: ["bb-project", "link-project"],
          description: "bb project id (proj_...) to link",
        },
        "unlink-bb-project": {
          type: "boolean",
          description: "Remove the bb project link",
        },
        "rename-prefix": {
          type: "string",
          placeholder: "PREFIX",
          description: "New task key prefix; existing task keys are rewritten",
        },
        json: JSON_OPTION,
      },
      constraints: [
        { kind: "at-most-one", options: ["folder", "no-folder"] },
        {
          kind: "at-most-one",
          options: ["link-bb-project", "unlink-bb-project"],
        },
      ],
      run(input) {
        return guard(async () => {
          const project = await resolveProject(domain, input.positionals["prefix-or-id"]);
          const folderAddress = input.options.folder;
          const folder = folderAddress ? await resolveFolder(domain, folderAddress) : undefined;
          const renamePrefix = input.options["rename-prefix"];
          const changes = {
            prefix: renamePrefix === undefined ? undefined : normalizePrefix(renamePrefix),
            name: input.options.name,
            color: input.options.color,
            folderId: input.options["no-folder"] ? null : folder?.id,
            linkedBbProjectId: input.options["unlink-bb-project"]
              ? null
              : input.options["link-bb-project"],
          };
          if (
            changes.prefix === undefined &&
            changes.name === undefined &&
            changes.color === undefined &&
            changes.folderId === undefined &&
            changes.linkedBbProjectId === undefined
          ) {
            throw new CliError("no project changes were provided", { code: "no_changes" });
          }
          const updated = updateProject(bb, store, project.id, changes);
          return input.options.json
            ? JSON.stringify({ project: updated })
            : `Updated project ${updated.prefix}  ${updated.name}`;
        });
      },
    }),
  };
}
