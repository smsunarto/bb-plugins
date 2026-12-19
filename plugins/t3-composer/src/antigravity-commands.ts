import {
  experimental_searchPickerOptions as searchPickerOptions,
  type ExperimentalComposerCommandSuggestion as Command,
  type ExperimentalComposerCommandSuggestionGroup as Group,
} from "@get-bb/plugin-sdk/app";

// agy 1.6.1 available_commands_update in an empty workspace, before any user skills.
const fallback: Command[] = [
  { name: "goal", description: "Run until the specified goal is completely finished." },
  {
    name: "compact",
    description: "Compact the conversation now (summarize history to free up the context window).",
  },
  {
    name: "schedule",
    description: "Run an instruction on a recurring schedule or as a one-time timer.",
  },
  { name: "browser", description: "Invoke a browser agent for web tasks." },
  { name: "plan", description: "Plan carefully before executing a task." },
  { name: "grill-me", description: "Interview me to align on a plan." },
  {
    name: "teamwork",
    description: "Invoke a team of agents to autonomously tackle large projects.",
  },
  {
    name: "learn",
    description: "Reflect on recent successes or corrections to capture reusable skills or rules.",
  },
  { name: "boost", description: "Invoke the Boost multi-agent orchestrator for complex tasks." },
  {
    name: "agy-customizations",
    description:
      "Comprehensive guide and reference for the Antigravity Customization System. Use to explain how customizations work, their loading priority, discovery mechanisms, and to guide the creation of skills, rules, plugins, hooks, and MCP servers.",
  },
  {
    name: "antigravity-guide",
    description:
      'Guide and live docs workflow for Google Antigravity (AGY, `agy` CLI, App, IDE, extensions, Python SDK). Activate for questions on Antigravity features, models, sign-in, plans, Google Workspace, Gemini for business (Team Standard and Team Premium), pay-as-you-go (PAYG), pricing, billing, quotas, AI credits, upgrades, releases, or customizations\u2014including short names ("Neon", "Carbon", "Hydrogen", "Orchestrator") when asking about models or plans, not unrelated products like Neon Postgres.',
  },
  {
    name: "run-workflow",
    description:
      "How to write and run a dynamic workflow script with the `run_workflow` tool: a Python script that orchestrates many agents with `agent`, `parallel`, `pipeline`, and `phase`. Use when a task splits into many independent or staged pieces of agent work (fan out over files, modules, bugs, or review angles, then aggregate), or when the user asks for a workflow. Don't use for a single delegated task (use a subagent) or for legacy workflow files (see migrate-workflows).",
  },
  {
    name: "swarm",
    description:
      "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when the work splits into pieces that can be done at the same time, or when a second pair of eyes should check the first pair's work.",
  },
  { name: "usage", description: "Show session token usage and account quota" },
].map(({ name, description }) => ({
  kind: "command",
  source: "command",
  origin: "builtin",
  name,
  description,
  argumentHint: null,
  submitOnSelect: false,
}));

// The SDK merges bb's built-ins with the ACP list under one heading. Only
// non-host commands in the full (unfiltered) group indicate a session list.
const hostCommands = new Set(["handoff", "clear", "compact"]);

export function antigravityCommands(groups: readonly Group[], text: string): readonly Group[] {
  const commands = groups.find((group) => group.key === "agent-command");
  const items = commands?.suggestions ?? [];
  const hasSession = items.some((item) => !item.pluginId && !hostCommands.has(item.name));
  const names = new Set(groups.flatMap((group) => group.suggestions.map((item) => item.name)));
  const first = hasSession
    ? items
    : [...fallback.filter((item) => !names.has(item.name)), ...items];
  const ordered: Group[] = [
    { key: "agent-command", label: commands?.label ?? "Commands", suggestions: first },
    ...groups.filter((group) => group !== commands),
  ];
  const query = text.trim().toLowerCase();
  if (!query) return ordered;

  // Keep a matching skill ahead of a command that only mentions it in prose.
  const matches = ordered.flatMap((group) => {
    const byName = searchPickerOptions({
      options: group.suggestions,
      query,
      getLabel: (item) => item.name,
    });
    const matched = new Set(byName);
    const byDescription = group.suggestions.filter(
      (item) =>
        !matched.has(item) &&
        (item.description?.toLowerCase().includes(query) ||
          item.argumentHint?.toLowerCase().includes(query)),
    );
    const suggestions = [...byName, ...byDescription];
    if (!suggestions.length) return [];
    const name = byName[0]?.name.toLowerCase();
    const rank = name === query ? 0 : name?.startsWith(query) ? 1 : name ? 2 : 3;
    return [{ rank, group: { ...group, suggestions } }];
  });
  return matches.sort((a, b) => a.rank - b.rank).map((match) => match.group);
}
