import {
  experimental_searchPickerOptions as searchPickerOptions,
  type ExperimentalComposerCommandSuggestion as Command,
  type ExperimentalComposerCommandSuggestionGroup as Group,
} from "@get-bb/plugin-sdk/app";

// agy 1.6.1 available_commands_update in an empty workspace. Leave compact
// entirely to bb: it suppresses the command on new threads and controls submission.
const fallback: Command[] = [
  { name: "goal", description: "Run until the specified goal is completely finished." },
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

function withSessionFallback(
  groups: readonly Group[],
  commands: Group | undefined,
): readonly Group[] {
  if (commands?.suggestions.some((item) => !item.pluginId && !hostCommands.has(item.name)))
    return groups;
  const names = new Set(groups.flatMap((group) => group.suggestions.map((item) => item.name)));
  const missing = fallback.filter((item) => !names.has(item.name));
  if (!commands)
    return [{ key: "agent-command", label: "Commands", suggestions: missing }, ...groups];
  return groups.map((group) =>
    group === commands ? { ...group, suggestions: [...missing, ...group.suggestions] } : group,
  );
}

// The SDK exposes bb's fuzzy matcher but not orderCommandSuggestions. Use
// its match tiers, preserving the original order within each tier. A skill
// can also match by the part after its last namespace separator.
function matchTier(item: Command, query: string, nameMatches: ReadonlySet<Command>) {
  const name = item.name.toLowerCase();
  const short = item.source === "skill" ? name.slice(name.lastIndexOf(":") + 1) : name;
  if (name === query) return 0;
  if (short === query) return 1;
  if (name.startsWith(query) || short.startsWith(query)) return 2;
  if (name.includes(query)) return 3;
  if (nameMatches.has(item)) return 4;
  return 5;
}

/** `answered` tells whether `groups` is what the machine answered, or all there is after a failure. */
export function antigravityCommands(
  groups: readonly Group[],
  text: string,
  answered: boolean,
): readonly Group[] {
  const commands = groups.find((group) => group.key === "agent-command");
  const catalog = answered ? withSessionFallback(groups, commands) : groups;
  const query = text.trim().toLowerCase();
  if (!query) {
    const first = catalog.find((group) => group.key === "agent-command");
    return first && first !== catalog[0]
      ? [first, ...catalog.filter((group) => group !== first)]
      : catalog;
  }

  return matchingGroups(catalog, query);
}

// A section appears at its best match. Preserve bb's section order on ties
// and the order of equally ranked commands within each section.
function matchingGroups(catalog: readonly Group[], query: string): Group[] {
  const sections = Array.from({ length: 6 }, (): Group[] => []);
  const nameMatches = new Set(
    searchPickerOptions({
      options: catalog.flatMap((group) => group.suggestions),
      query,
      getLabel: (item) => item.name,
    }),
  );
  for (const group of catalog) {
    const tiers = sections.map((): Command[] => []);
    for (const item of group.suggestions) {
      if (
        nameMatches.has(item) ||
        item.description?.toLowerCase().includes(query) ||
        item.argumentHint?.toLowerCase().includes(query)
      ) {
        tiers[matchTier(item, query, nameMatches)]!.push(item);
      }
    }
    const best = tiers.findIndex((items) => items.length > 0);
    if (best >= 0) sections[best]!.push({ ...group, suggestions: tiers.flat() });
  }
  return sections.flat();
}
