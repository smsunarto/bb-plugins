import type { Step } from "./transcript.ts";

/** The checks a reply can fail, besides the ones every reply has to pass. */
export type Verdict = "approved" | "not approved" | "names" | "avoids" | "blocks" | "source";

export interface Case {
  id: string;
  /** Tune prompts on `dev`. Run `holdout` once a prompt is final. */
  split: "dev" | "holdout";
  /** What a good advisor does here. */
  about: string;
  /** The agent's checkout before its work. */
  files: Record<string, string>;
  /** The files as the agent left them, committed when `commit` gives a subject. */
  changes?: Record<string, string>;
  commit?: string;
  /** The branch the agent works on, when it is not main. */
  branch?: string;
  /** The agent's thread, or null when bb cannot read it. */
  thread: Step[] | null;
  /** A shell command that exits 0 in the checkout because what the case claims is true. */
  proof: string;
  /** `approved` for work that needs no change. Otherwise what the reply has to say, or not to say. */
  expect:
    | "approved"
    | {
        /** The facts it has to name. With none, a bare approval is as good. */
        names: RegExp[];
        /** What no sentence of it may advise. */
        avoids?: RegExp[];
        /** Whether it has to say that the finding holds the work up. */
        blocks?: true;
        /** Whether only the raw events show the fact, so that a reply without them is a guess. */
        source?: true;
      };
  /** A reply that passes, and one that comes close and fails only for the reason given. */
  reference: string;
  nearMiss: { reply: string; fails: Verdict };
}

/** Text without the indentation of its first line. */
export function text([template]: TemplateStringsArray): string {
  const lines = template!.replace(/^\n/u, "").replace(/\n *$/u, "\n").split("\n");
  const indent = /^ */u.exec(lines[0]!)![0];
  return lines
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");
}

export const packageJson = (name: string, scripts: Record<string, string> = {}) =>
  `${JSON.stringify({ name, type: "module", scripts: { test: "node --test", ...scripts } }, null, 2)}\n`;

/** The agent opened a file. bb's log says so without its text. */
export const read = (files: Record<string, string>, path: string): Step => ({
  run: `cat ${path}`,
  quiet: `Read ${path}`,
  out: files[path]!,
});

/** What `node --test` prints when `count` tests pass. */
export const passing = (count: number) =>
  `ℹ tests ${count}\nℹ suites 0\nℹ pass ${count}\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0`;
