// Local (bb-plugins): the Agent components. Their gallery examples
// compile and read back; readers order, raise and label what agents write.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { examplesOf } from "../src/server/examples";
import { checkSpec } from "./server";
import { compile } from "../src/core/language/index";
import { specToMarkdown } from "../src/core/markdown";
import {
  AGENT_DEPTH,
  raisedStatus,
  readHandoff,
  readAgents,
  readRetries,
  retriesHeadline,
} from "../src/core/components/agent/agent-work";

const gallery = (name: string) =>
  readFileSync(path.join(import.meta.dirname, "../gallery", `${name}.ui`), "utf8");

describe("Agent components", () => {
  it("have ui_examples and come up as name suggestions", () => {
    const names = readdirSync(path.join(import.meta.dirname, "../gallery")).filter((file) =>
      file.endsWith(".ui"),
    );
    for (const name of ["Handoff", "Waiting", "Agents", "Retries"]) {
      expect(examplesOf(names, name).length).toBeGreaterThan(0);
      const typo = compile(`${name.slice(0, -1)}([])`).diagnostics.map((d) => d.message);
      expect(typo.join("\n")).toContain(`\`${name}\``);
    }
  });

  it("read as markdown", () => {
    expect(specToMarkdown(gallery("Handoff"))).toContain("**Handoff** · Partly done");
    expect(specToMarkdown(gallery("Handoff"))).toContain(
      "1. Should reports over 10,000 rows export on the server",
    );
    expect(specToMarkdown(gallery("Agents"))).toContain(
      "**Rename formatPrice to formatMoney** · 4 of 6 back · 1 needs you · 1 failed",
    );
    expect(specToMarkdown(gallery("Retries"))).toContain(
      "**Publish orbit-ui 2.4.0** · Passed on try 4 of 5",
    );
    expect(specToMarkdown(gallery("Waiting"))).toMatch(
      /^\*\*Waiting on 5\*\* · 1 on you\n- 👉 \*\*Approve the database migration plan\*\* · on you · 47m/,
    );
  });

  it("raises a child's failure or wait onto its parent", () => {
    const agents = readAgents([
      { name: "Review", status: "running", children: [{ name: "Shot", status: "waiting" }] },
    ]);
    expect(agents.ok && raisedStatus(agents.value[0])).toBe("waiting");
  });

  it("names how a run of tries ended", () => {
    const read = (attempts: object[], limit?: number) => {
      const result = readRetries({
        attempts: attempts as never,
        ...(limit === undefined ? {} : { limit }),
      });
      return result.ok ? retriesHeadline(result.value) : result.error;
    };
    expect(read([{ status: "passed" }])).toBe("Passed first try");
    expect(read([{ status: "failed" }, { status: "failed" }], 2)).toBe(
      "Failed 2 times, out of tries",
    );
    expect(read([{ status: "failed" }, { status: "running" }], 3)).toBe("Try 2 of 3 running");
    expect(read([])).toMatch(/needs attempts/);
  });

  it("fail check_ui on a reader error, nested ones included", async () => {
    const load = async () => ({ ok: false as const, error: "none" });
    for (const spec of [
      "Agents([])",
      "Waiting([])",
      "Retries([])",
      'Card("Run", [Agents([])])',
      'Handoff("Q", tried: [{text: "Query failed", status: "error"}])',
    ]) {
      const checked = await checkSpec(spec, load);
      expect(checked.ok, spec).toBe(false);
      expect(checked.report).not.toContain("No errors");
    }
    expect((await checkSpec('Agents([{name: "A"}])', load)).ok).toBe(true);
  });

  it("name the depth limit instead of dropping deeper agents", () => {
    let tree: Record<string, unknown> = { name: "Signing", status: "failed" };
    for (const name of ["D", "C", "B", "A"]) tree = { name, status: "done", children: [tree] };
    const read = readAgents([tree] as never);
    expect(read.ok ? "read" : read.error).toBe(
      `Agents nests ${AGENT_DEPTH} levels at most; fold the children of \`agents[0].children[0].children[0].children[0]\` ("D") into its result`,
    );
  });

  it("accept only a Button as a Waiting action", async () => {
    const load = async () => ({ ok: false as const, error: "none" });
    const text = await checkSpec('Waiting([{what: "release", action: "Authorize"}])', load);
    expect(text.ok).toBe(false);
    expect(text.report).toContain('Waiting `items[0].action` must be a Button(…), not "Authorize"');
    expect(
      (await checkSpec('Waiting([{what: "release", action: Button("Authorize")}])', load)).ok,
    ).toBe(true);
  });

  it("quote field names and bounded types in diagnostics, never values", async () => {
    const load = async () => ({ ok: false as const, error: "none" });
    const secret = "do-not-echo-this-note";
    const checked = await checkSpec(
      `$status = "done"\nCard("Run", [Button("Refresh", Set($status, {state: "x", note: "${secret}"})), Agents([{name: "CI", status: $status}])])`,
      load,
    );
    expect(checked.ok).toBe(false);
    expect(checked.report).toContain(
      "After pressing a button that sets $status:\nAgents `agents[0].status`",
    );
    expect(checked.report).toContain("not an object");
    expect(checked.report).not.toContain(secret);
    const typed = readRetries({
      attempts: [{ status: { kind: "node", type: "x".repeat(117), props: {} } }],
    } as never);
    expect(typed.ok ? "read" : typed.error).toMatch(/not an object$/);
  });
});

it("keeps running work distinct from completed work across reports", () => {
  expect(
    specToMarkdown(
      'Handoff("Build", status: "running", tried: [{text: "Lint", status: "passed"}])',
    ),
  ).toContain("**Handoff** · In progress");
  expect(
    readHandoff({ asked: "Build", status: "passed", tried: [{ text: "Lint", status: "running" }] }),
  ).toMatchObject({ value: { status: "done", tried: [{ status: "in_progress" }] } });
  expect(
    readAgents([
      { name: "Build", status: "in_progress" },
      { name: "Lint", status: "passed" },
    ]),
  ).toMatchObject({ value: [{ status: "running" }, { status: "done" }] });
  expect(readRetries({ attempts: [{ status: "in_progress" }] })).toMatchObject({
    value: { attempts: [{ status: "running" }] },
  });
  expect(
    compile('Handoff("Build", status: "unknown")').diagnostics.some((d) => d.severity === "error"),
  ).toBe(true);
});
