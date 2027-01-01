import type { InstructionFiles } from "@bb-plugins/instructions";
import { createHash } from "node:crypto";
import { CAPTAIN_SKILLS, parseRole, ROLE_SPECS, type Role } from "../core/roles.ts";
import type { Served, Store } from "./store.ts";

/**
 * A live provider session keeps the instructions it was built with, so an edit
 * to Captain's instruction files never reaches a running Captain or crew
 * thread. `configure` records the fixed plugin part it served each thread,
 * once, with the inputs that rendered it; the background check re-renders
 * those inputs against today's files and sends the thread the difference.
 * Drive files are not part of it: they reach threads their own way.
 */

/** Everything the fixed part depends on besides the files themselves. */
export type InstructionSpec =
  | { kind: "captain"; name: string; drive: string | null }
  | { kind: "crew"; captain: string; drive: string | null; role: Role | null };

/** The plugin-owned part of a thread's instructions: rule text, then skills. */
export function renderFixed(
  files: InstructionFiles,
  spec: InstructionSpec,
): { fixed: string[]; skills: string[] } {
  if (spec.kind === "captain") {
    return {
      fixed: [
        files.read("captain", {
          name: JSON.stringify(spec.name),
          drive: spec.drive ?? "(not yet known; run `bb captain drive read CAPTAIN.md`)",
        }),
      ],
      skills: [...CAPTAIN_SKILLS],
    };
  }
  const rules = files.read("crew", {
    captain: JSON.stringify(spec.captain),
    drive: spec.drive ?? "(unknown)",
    report: files.read("report"),
  });
  return {
    fixed: spec.role === null ? [rules] : [rules, files.read(ROLE_SPECS[spec.role].contract)],
    skills: spec.role === null ? [] : [...ROLE_SPECS[spec.role].skills],
  };
}

/** The text a fingerprint covers: the rules, then one line listing the skills. */
export function servedText(rendered: { fixed: readonly string[]; skills: readonly string[] }) {
  const skills = rendered.skills.length === 0 ? "(none)" : rendered.skills.join(", ");
  return `${rendered.fixed.filter((text) => text.trim() !== "").join("\n\n")}\n\nSkills: ${skills}`;
}

export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Record what `configure` served a thread. Only the first record per thread
 * sticks: `configure` also runs on every later turn, and those turns keep the
 * session's first instructions. A failure is logged, never thrown, so it
 * cannot cost the thread its instructions.
 */
export function recordServed(
  deps: { store: Pick<Store, "recordServed">; now: () => number; warn: (line: string) => void },
  threadId: string,
  captainId: string,
  spec: InstructionSpec,
  rendered: { fixed: readonly string[]; skills: readonly string[] },
): void {
  try {
    const text = servedText(rendered);
    deps.store.recordServed({
      threadId,
      captainId,
      spec: JSON.stringify(spec),
      text,
      fingerprint: fingerprint(text),
      servedAt: deps.now(),
    });
  } catch (error) {
    deps.warn(`served instructions not recorded for ${threadId}: ${(error as Error).message}`);
  }
}

/** A stored spec, or null when it no longer parses (a role since removed, a corrupt row). */
export function parseSpec(json: string): InstructionSpec | null {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    const drive = typeof value["drive"] === "string" ? value["drive"] : null;
    if (value["kind"] === "captain" && typeof value["name"] === "string") {
      return { kind: "captain", name: value["name"], drive };
    }
    if (value["kind"] === "crew" && typeof value["captain"] === "string") {
      const role = value["role"] === null ? null : parseRole(value["role"]);
      if (role === null && value["role"] !== null) return null;
      return { kind: "crew", captain: value["captain"], drive, role };
    }
    return null;
  } catch {
    return null;
  }
}

/** One thread's pending change: the text to send, and the record to move to once sent. */
export type InstructionChange = {
  threadId: string;
  from: { text: string; fingerprint: string };
  to: { text: string; fingerprint: string };
  /** What the change shows: a unified diff, or the whole new text when that is shorter. */
  form: "diff" | "full";
  change: string;
};

/** The change each served thread has not been told about; unchanged threads are left out. */
export function pendingChanges(
  files: InstructionFiles,
  served: readonly Served[],
): InstructionChange[] {
  return served.flatMap((row) => {
    const spec = parseSpec(row.spec);
    if (spec === null) return [];
    const text = servedText(renderFixed(files, spec));
    const next = fingerprint(text);
    if (next === row.fingerprint) return [];
    const diff = unifiedDiff(row.text, text);
    // Four backticks, so a fence inside the instruction text cannot close this one.
    const [form, change] =
      diff.length <= text.length
        ? (["diff", `\`\`\`\`diff\n${diff}\n\`\`\`\``] as const)
        : (["full", text] as const);
    return [
      {
        threadId: row.threadId,
        from: { text: row.text, fingerprint: row.fingerprint },
        to: { text, fingerprint: next },
        form,
        change,
      },
    ];
  });
}

type DiffOp = { kind: " " | "-" | "+"; line: string };

/**
 * Line-based LCS unified diff with `context` lines around each change, small
 * enough for instruction files (a few hundred lines).
 */
export function unifiedDiff(before: string, after: string, context = 3): string {
  const ops = lineOps(before.split("\n"), after.split("\n"));
  const changed = ops.flatMap((op, index) => (op.kind === " " ? [] : [index]));
  if (changed.length === 0) return "";
  const ranges: [number, number][] = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const last = ranges.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = end;
    else ranges.push([start, end]);
  }
  const out: string[] = [];
  for (const [start, end] of ranges) {
    const aStart = ops.slice(0, start).filter((op) => op.kind !== "+").length;
    const bStart = ops.slice(0, start).filter((op) => op.kind !== "-").length;
    const hunk = ops.slice(start, end);
    const aLen = hunk.filter((op) => op.kind !== "+").length;
    const bLen = hunk.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${aStart + 1},${aLen} +${bStart + 1},${bLen} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.line}`);
  }
  return out.join("\n");
}

function lineOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  const lcs = lcsTable(a, b);
  const raw: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const same = i < a.length && j < b.length && a[i] === b[j];
    const add =
      !same && j < b.length && (i === a.length || cell(lcs, i, j + 1) >= cell(lcs, i + 1, j));
    if (same) {
      raw.push({ kind: " ", line: a[i] as string });
      i++;
      j++;
    } else if (add) {
      raw.push({ kind: "+", line: b[j] as string });
      j++;
    } else {
      raw.push({ kind: "-", line: a[i] as string });
      i++;
    }
  }
  return removalsFirst(raw);
}

function lcsTable(a: readonly string[], b: readonly string[]): number[][] {
  const lcs = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      (lcs[i] as number[])[j] =
        a[i] === b[j]
          ? cell(lcs, i + 1, j + 1) + 1
          : Math.max(cell(lcs, i + 1, j), cell(lcs, i, j + 1));
    }
  }
  return lcs;
}

const cell = (table: number[][], i: number, j: number): number => table[i]?.[j] ?? 0;

/** Show each run of changes as removals followed by additions, as diff tools do. */
function removalsFirst(ops: readonly DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  let run: DiffOp[] = [];
  const flush = () => {
    out.push(...run.filter((op) => op.kind === "-"), ...run.filter((op) => op.kind === "+"));
    run = [];
  };
  for (const op of ops) {
    if (op.kind === " ") {
      flush();
      out.push(op);
    } else run.push(op);
  }
  flush();
  return out;
}

/** An old role or a role-less session cannot satisfy this dispatch's contract. */
export function servedCrewContract(
  store: Pick<Store, "servedOf">,
  threadId: string,
  captainId: string,
  role: Role,
): boolean {
  const [row] = store.servedOf([threadId]);
  if (row?.captainId !== captainId) return false;
  const spec = parseSpec(row.spec);
  return spec?.kind === "crew" && spec.role === role;
}
