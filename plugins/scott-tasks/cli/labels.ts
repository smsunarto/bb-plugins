import { cliCommand } from "@get-bb/plugin-sdk";
import { table } from "./format";
import {
  ACCENT_COLOR_HELP,
  DEFAULT_LABEL_COLOR,
  JSON_OPTION,
  REQUIRED_PROJECT_OPTION,
  groupCommand,
  guard,
  projectLabels,
  requiredProject,
  resolveLabel,
  type CliDeps,
} from "./shared";

export function labelCommands({ domain }: CliDeps) {
  return {
    label: groupCommand("label", "Create, list, or delete project labels", [
      ["create", "Create a label in a project"],
      ["list", "List a project's labels"],
      ["delete", "Delete a label"],
    ]),
    "label create": cliCommand({
      summary: "Create a project label",
      options: {
        project: REQUIRED_PROJECT_OPTION,
        name: { type: "string", required: true, description: "Label name" },
        color: {
          type: "string",
          default: DEFAULT_LABEL_COLOR,
          description: `Label color: ${ACCENT_COLOR_HELP}`,
        },
        json: JSON_OPTION,
      },
      unexpectedPositionalHint: "the label name belongs in --name <name>.",
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const result = await domain.createLabel({
            projectId: project.id,
            name: input.options.name,
            color: input.options.color,
          });
          return input.options.json
            ? JSON.stringify(result)
            : `Created label ${result.label.name}  ${result.label.id}`;
        });
      },
    }),
    "label list": cliCommand({
      summary: "List a project's labels",
      options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const labels = await projectLabels(domain, project.id);
          return input.options.json
            ? JSON.stringify({ labels })
            : table(
                ["NAME", "COLOR", "ID"],
                labels.map((label) => [label.name, label.color, label.id]),
                "No labels.",
              );
        });
      },
    }),
    "label delete": cliCommand({
      summary: "Delete a project label",
      positionals: [
        {
          name: "name-or-id",
          description: "Label name or its ULID",
          required: true,
        },
      ],
      options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const label = resolveLabel(
            await projectLabels(domain, project.id),
            input.positionals["name-or-id"],
          );
          const result = await domain.deleteLabel({ labelId: label.id });
          return input.options.json
            ? JSON.stringify({ ...result, label })
            : `Deleted label ${label.name}`;
        });
      },
    }),
  };
}
