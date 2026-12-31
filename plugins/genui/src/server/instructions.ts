import {
  instructionFiles,
  PLUGIN_INSTRUCTIONS_MAX_CHARS,
  TOOL_INSTRUCTIONS_MAX_CHARS,
} from "@bb-plugins/instructions";
import { ACTIONS } from "../core/language/builtins";
import { callSignature, COMPONENTS, componentSignature, TAUGHT_COMPONENTS } from "../core/catalog";
import type { ComponentGroup } from "../core/components/spec";

const instructionText = instructionFiles(import.meta.url);

// Keep discovery and the on-demand reference in sync with the same catalog.
function componentLines(section: "index" | "syntax" | "code-work"): string {
  const lines = new Map<ComponentGroup, string[]>();
  for (const name of TAUGHT_COMPONENTS) {
    const group = COMPONENTS[name].group;
    if (section === "code-work" && group !== "Evidence" && group !== "Agent") continue;
    const entries = lines.get(group) ?? [];
    entries.push(section === "index" ? name : componentSignature(name));
    lines.set(group, entries);
  }
  return [...lines]
    .map(([group, names]) => `${group}: ${names.join(section === "index" ? " " : " · ")}`)
    .join("\n");
}

const actions = Object.entries(ACTIONS)
  .map(([name, spec]) => callSignature(name, spec))
  .join(" ");
export const UI_INDEX = instructionText.read("tools/render_ui.instructions", {
  components: componentLines("index"),
  actions,
});

export const MODEL_CONTROLS = TAUGHT_COMPONENTS.filter((name) =>
  COMPONENTS[name].params.some((param) => param.name === "model"),
);
export const SHARING_GUIDE = instructionText.read("sharing", {
  controls: MODEL_CONTROLS.join(", "),
});

export const WEB_LOOKUPS_OFF = instructionText.read("web-lookups-off");
export const AGENT_INSTRUCTIONS = instructionText.read("inline-ui", { web: "" });
export const AGENT_INSTRUCTIONS_WEB_OFF = instructionText.read("inline-ui", {
  web: WEB_LOOKUPS_OFF,
});

export function referenceFor(topic: string, web: boolean): string | undefined {
  switch (topic) {
    case "syntax":
      return instructionText.read("syntax", {
        components: componentLines("syntax"),
        actions,
        sharing: SHARING_GUIDE,
      });
    case "code-work":
      return instructionText.read("code-work", {
        components: componentLines("code-work"),
      });
    case "recipes":
      return instructionText.read("recipes", {
        mapExample: web ? instructionText.read("examples/map") : WEB_LOOKUPS_OFF,
      });
  }
}

export function assertInstructionLimit(name: string, text: string, maxChars: number): void {
  if (text.length > maxChars) {
    throw new Error(
      `instructions/${name}.md renders ${text.length} characters; BB allows ${maxChars}`,
    );
  }
}

assertInstructionLimit("tools/render_ui.instructions", UI_INDEX, TOOL_INSTRUCTIONS_MAX_CHARS);
for (const text of [AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_WEB_OFF]) {
  assertInstructionLimit("inline-ui", text, PLUGIN_INSTRUCTIONS_MAX_CHARS);
}
