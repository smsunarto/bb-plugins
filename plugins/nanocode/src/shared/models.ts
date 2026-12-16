import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";

export const minimumVersion = "1.0.0";
export const defaultModel = "claude-opus-5-5";
export const installUrl = "https://github.com/nanocodexyz/nanocode/releases/tag/v1.0.0";
export const signIn =
  "Run `nanocode` on this machine and use /login codex, /login claude or /login google.";

export const tiers = [
  { id: "default", label: "Standard" },
  { id: "fast", label: "Fast" },
  { id: "ultrafast", label: "Ultrafast" },
];

export const effortLabels = new Map([
  ["none", "None"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["max", "Max"],
  ["ultra", "Ultra"],
  ["persistent", "Persistent"],
]);

export interface Preferences {
  orchestration: "code-mode" | "direct";
  delegation: "subagents" | "solo";
}

export const defaultPreferences: Preferences = {
  orchestration: "code-mode",
  delegation: "subagents",
};

export function sessionOptions(model: string, prefs: Preferences) {
  const options = [
    {
      id: "delegation",
      type: "select" as const,
      category: "mode",
      label: "Delegation",
      value: prefs.delegation,
      values: [
        { id: "subagents", label: "Allow subagents", description: "Let Nanocode delegate work." },
        { id: "solo", label: "Solo", description: "Keep all work with this agent." },
      ],
    },
  ];
  // The new-thread footer shows only the first option in the union of all
  // models, so keep the setting shared by every harness first.
  if (model.startsWith("gpt-")) {
    return [
      ...options,
      {
        id: "orchestration",
        type: "select" as const,
        category: "mode",
        label: "Codex tool calls",
        value: prefs.orchestration,
        values: [
          { id: "code-mode", label: "Code Mode", description: "Group calls in JavaScript cells." },
          { id: "direct", label: "Direct tools", description: "Call tools without JavaScript." },
        ],
      },
    ];
  }
  return options;
}

function displayName(id: string) {
  if (id.startsWith("gpt-"))
    return id
      .replace(/^gpt-/, "GPT-")
      .replace(/-([a-z]+)$/, (_, name: string) => " " + name[0]?.toUpperCase() + name.slice(1));
  if (id.startsWith("claude-"))
    return id.replace(
      /^claude-(\w+)-(\d+)-(\d+)$/,
      (_, name: string, major: string, minor: string) =>
        `Claude ${name[0]?.toUpperCase()}${name.slice(1)} ${major}.${minor}`,
    );
  if (id === "gemini-4-neon") return "Gemini 4 Neon";
  return id;
}

function modelRow(line: string, harness: string): AvailableModel | undefined {
  const row = /^\s+(\S+)\s+thinking\s+([\w/]+)\s+default\s+(\w+)(.*)$/.exec(line);
  if (!row) return;
  const [, id, levels, fallback, features] = row;
  if (!id || !levels || !fallback || id.startsWith("tempo/")) return;
  const efforts = [...new Set(levels.split("/"))].filter((level) => effortLabels.has(level));
  if (!efforts.includes(fallback)) return;
  const speeds = features?.trim().split(/\s+·\s+/) ?? [];
  return {
    id,
    model: id,
    displayName: displayName(id),
    description: `Nanocode · ${harness}`,
    isDefault: false,
    reasoningDiscovery: "known",
    defaultReasoningEffort: fallback,
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
      reasoningEffort,
      label: effortLabels.get(reasoningEffort),
      description:
        reasoningEffort === "none"
          ? "Skip extended reasoning"
          : `${effortLabels.get(reasoningEffort)} reasoning effort`,
    })),
    supportedServiceTiers: tiers.filter(({ id }) => speeds.includes(id)),
    sessionOptions: sessionOptions(id, defaultPreferences),
  };
}

// Nanocode prints one heading per harness followed by indented model rows.
// Ignore gateway price tables, progress notes and individual malformed rows.
export function parseModels(output: string, defaults = ""): AvailableModel[] {
  const saved = /^model\s+(\S+)/m.exec(defaults)?.[1];
  const preferred = /^thinking\s+(\S+)/m.exec(defaults)?.[1];
  const models = new Map<string, AvailableModel>();
  let harness = "";
  for (const line of output.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      harness = /^(?:Claude|Codex|Antigravity)$/.test(line) ? line : "";
      if (line.startsWith("OpenCode Go")) harness = "OpenCode Go";
      continue;
    }
    if (!harness) continue;
    const row = modelRow(line, harness);
    if (row && !models.has(row.id)) models.set(row.id, row);
  }
  const list = [...models.values()];
  const selected = models.get(saved ?? defaultModel) ?? models.get(defaultModel) ?? list[0];
  if (!selected) return list;
  selected.isDefault = true;
  if (
    preferred &&
    selected.id === saved &&
    selected.supportedReasoningEfforts.some((level) => level.reasoningEffort === preferred)
  )
    selected.defaultReasoningEffort = preferred;
  return list;
}

// Only shown until the checkout host answers its first model/list.
export const fallbackModels = parseModels(`Claude
  claude-opus-5-5 thinking low/medium/high/xhigh/max default xhigh fast
  claude-sonnet-5-5 thinking low/medium/high/xhigh/max default medium
Codex
  gpt-6.3-astra thinking low/medium/high/xhigh/max/ultra/persistent default low fast
  gpt-6.2-astra thinking low/medium/high/xhigh/max/ultra default low fast · ultrafast
  gpt-6.2-sol thinking low/medium/high/xhigh/max/ultra default low fast · ultrafast
  gpt-6-astra thinking low/medium/high/xhigh/max/ultra default low fast · ultrafast
  gpt-6.1-sol thinking low/medium/high/xhigh/max/ultra default low fast · ultrafast
  gpt-6.1-terra thinking none/low/medium/high/xhigh/max/ultra default low fast
  gpt-6-luna thinking none/low/medium/high/xhigh/max default medium fast
Antigravity
  gemini-4-neon thinking low/medium/high/xhigh default high`);
