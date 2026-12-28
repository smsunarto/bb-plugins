/** An agent's thread, printed the way `bb thread log` prints a real one. */

export type Step =
  | { user: string }
  | { think: string }
  | { say: string }
  /** A command. `quiet` ones only looked at files: the verbose log lists them without output. */
  | { run: string; out: string; exit?: number; quiet?: string }
  | { edit: string; diff: string }
  | { create: string; text: string }
  /** A web page. No log format but the raw events holds its text. */
  | { fetch: string; text: string };

export type Format = "minimal" | "verbose" | "json";

const indent = (text: string, by: string) =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : by + line))
    .join("\n");

const header = (label: string) => `── ${label} ${"─".repeat(Math.max(0, 56 - label.length))}`;

/** One piece of work. `did` and `what` make its part of a group's title: ran 2 commands. */
interface Work {
  title: string;
  body: string;
  did: string;
  what: string;
}

/** The work a step stands for, or null when it is a message. */
function work(step: Step): Work | null {
  if ("run" in step) {
    if (step.quiet !== undefined)
      return { title: step.quiet, body: "", did: "explored", what: "file" };
    const exit =
      step.exit === undefined ? (step.out === "" ? "\nexit code 0" : "") : `\nexit ${step.exit}`;
    const output = step.out === "" ? "" : `\n${step.out}`;
    return {
      title: `Ran ${step.run.split("\n")[0]}`,
      body: `$ ${step.run}${output}${exit}`,
      did: "ran",
      what: "command",
    };
  }
  if ("edit" in step)
    return { title: `Edited ${step.edit}`, body: step.diff, did: "edited", what: "file" };
  if ("create" in step) {
    const lines = step.text.trimEnd().split("\n");
    const diff = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)];
    return {
      title: `Created ${step.create} +${lines.length}`,
      body: diff.join("\n"),
      did: "created",
      what: "file",
    };
  }
  if ("fetch" in step)
    return { title: `Fetched: ${step.fetch}`, body: "", did: "researched", what: "page" };
  return null;
}

/** A group's title, such as "Ran 2 commands, explored 1 file". */
function groupTitle(group: readonly Work[]): string {
  const counts = new Map<string, number>();
  for (const { did, what } of group) {
    const key = `${did} # ${what}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const title = [...counts]
    .map(([key, count]) => key.replace("#", String(count)) + (count > 1 ? "s" : ""))
    .join(", ");
  return title[0]!.toUpperCase() + title.slice(1);
}

function print(steps: readonly Step[], verbose: boolean): string {
  const blocks: string[] = [];
  let group: Work[] = [];
  const flush = () => {
    const [only] = group;
    if (group.length === 1 && only && verbose) {
      blocks.push(`${header(only.title)}${only.body && `\n${indent(only.body, "  ")}`}`);
    } else if (group.length > 0) {
      const rows = group.map(
        ({ title, body }) => `── ${title}${body && `\n${indent(body, "  ")}`}`,
      );
      const details = verbose ? `\n${indent(rows.join("\n"), "  ")}` : "";
      blocks.push(`${header(groupTitle(group))}${details}`);
    }
    group = [];
  };
  for (const step of steps) {
    const item = work(step);
    if (item !== null) {
      group.push(item);
      continue;
    }
    flush();
    if ("user" in step) blocks.push(`${header("User")}\n${step.user}`);
    if ("say" in step) blocks.push(`${header("Assistant")}\n${step.say}`);
    if ("think" in step && verbose)
      blocks.push(`${header("Thought")}\n${indent(step.think, "  ")}`);
  }
  flush();
  return `${blocks.join("\n\n")}\n`;
}

/** The raw events, which alone keep what quiet commands and web pages returned. */
function events(steps: readonly Step[]): object[] {
  return steps.map((step, index) => {
    const at = { id: `evt_${index + 1}`, seq: index + 1 };
    if ("user" in step)
      return { ...at, type: "turn/input/accepted", data: { input: [{ text: step.user }] } };
    const id = `item_${index + 1}`;
    const item = () => {
      if ("say" in step) return { type: "agentMessage", id, text: step.say };
      if ("think" in step) return { type: "reasoning", id, content: [step.think] };
      if ("fetch" in step) return { type: "webFetch", id, url: step.fetch, resultText: step.text };
      if ("run" in step)
        return {
          type: "commandExecution",
          id,
          command: step.run,
          aggregatedOutput: step.out,
          exitCode: step.exit ?? 0,
        };
      return "edit" in step
        ? { type: "fileChange", id, path: step.edit, diff: step.diff }
        : { type: "fileChange", id, path: step.create, diff: work(step)!.body };
    };
    return { ...at, type: "item/completed", data: { item: item() } };
  });
}

export const log = (steps: readonly Step[], format: Format) =>
  format === "json"
    ? `${JSON.stringify(events(steps), null, 2)}\n`
    : print(steps, format === "verbose");
