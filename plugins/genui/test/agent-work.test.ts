// Local (bb-plugins): the Agent components. Their gallery examples
// compile and read back; readers order, raise and label what agents write.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { examplesOf } from "../src/server/examples";
import { checkSpec } from "../src/server/fallback";
import { TAUGHT_COMPONENTS } from "../src/core/catalog";
import { compile } from "../src/core/language/index";
import { specToMarkdown } from "../src/core/markdown";
import {
  AGENT_DEPTH,
  raisedStatus,
  readHandoff,
  readAgents,
  readRetries,
  readWaiting,
  retriesHeadline,
  waitLabel,
} from "../src/core/components/agent/agent-work";

const gallery = (name: string) =>
  readFileSync(path.join(import.meta.dirname, "../gallery", `${name}.ui`), "utf8");

describe("Agent components", () => {
  it("are taught", () => {
    for (const name of ["Handoff", "Waiting", "Agents", "Retries"]) {
      expect(TAUGHT_COMPONENTS as readonly string[]).toContain(name);
    }
  });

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

  it("labels waits coarsely", () => {
    expect([
      waitLabel(4),
      waitLabel(90),
      waitLabel(3900),
      waitLabel(200_000),
      waitLabel(null),
    ]).toEqual(["4s", "1m", "1h 05m", "2d", ""]);
  });

  it("raises a child's failure or wait onto its parent", () => {
    const agents = readAgents([
      { name: "Review", status: "running", children: [{ name: "Shot", status: "waiting" }] },
    ]);
    expect(agents.ok && raisedStatus(agents.value[0])).toBe("waiting");
  });

  it("puts the user's waits first, then the longest", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const items = readWaiting(
      [
        { what: "CI", on: "ci", since: "2026-12-06T11:00:00Z" },
        { what: "Mine, new", on: "you", waited: 60 },
        { what: "Thread", on: "thread", waited: 7200 },
      ],
      now,
    );
    expect(items.ok && items.value.map((item) => item.what)).toEqual(["Mine, new", "Thread", "CI"]);
    // Sorted by age at each tick: a live wait passes a fixed one as it grows.
    const start = Date.parse("2026-12-06T12:00:30Z");
    const rows = [
      { what: "fixed CI", on: "ci", waited: 120 },
      { what: "live CI", on: "ci", since: "2026-12-06T12:00:00Z" },
    ];
    const order = (at: number) => {
      const read = readWaiting(rows as never, at);
      return read.ok && read.value.map((item) => item.what);
    };
    expect(order(start)).toEqual(["fixed CI", "live CI"]);
    expect(order(start + 180_000)).toEqual(["live CI", "fixed CI"]);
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

  it("reject an unknown status; only an omitted one gets a default", () => {
    const handoff = readHandoff({
      asked: "Query database",
      tried: [{ text: "Query failed", status: "error" }],
    });
    expect(handoff.ok ? "read" : handoff.error).toBe(
      'Handoff `tried[0].status` must be done, partial, failed, skipped or in_progress, not "error"',
    );
    const omitted = readHandoff({ asked: "Query database", tried: [{ text: "Query ran" }] });
    expect(omitted.ok && omitted.value.tried[0].status).toBe("done");
    const retries = readRetries({ attempts: [{ status: "flaky" }] });
    expect(retries.ok ? "read" : retries.error).toMatch(/attempts\[0\]\.status` must be/);
    expect(readAgents([{ name: "A", status: "blocked" }]).ok).toBe(false);
    expect(readWaiting([{ what: "A", on: "boss" }]).ok).toBe(false);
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

  it("treats pending agents as waiting without inferring an owner", async () => {
    const load = async () => ({ ok: false as const, error: "none" });
    for (const on of ["you", "external", undefined]) {
      const check = (status: string) =>
        checkSpec(`Agents(${JSON.stringify([{ name: "Build", status, on }])})`, load);
      const pending = await check("pending");
      expect(pending.ok).toBe(true);
      expect(pending.report).toEqual((await check("waiting")).report);
      expect(pending.report).toContain(on === "you" ? "1 needs you" : "1 waiting");
      if (on !== "you") expect(pending.report).not.toContain("needs you");
      expect((await check("unknown")).ok).toBe(false);
    }
  });

  it("say needs you only when the data names the user", () => {
    const md = (agents: object[]) => specToMarkdown(`Agents(${JSON.stringify(agents)})`);
    expect(md([{ name: "Review", status: "waiting", result: "CI is still running" }])).toContain(
      "0 of 1 back · 1 waiting\n",
    );
    expect(md([{ name: "Review", status: "waiting", on: "you" }])).toContain("· 1 needs you");
  });

  it("keep actions, steps and times in the text version", () => {
    expect(
      specToMarkdown(
        'Waiting([{what: "Release", on: "you", action: Button("Authorize release")}])',
      ),
    ).toContain("**Release** · on you · Option: Authorize release");
    expect(specToMarkdown('Agents([{name: "Review", steps: 7, duration: 42}])')).toContain(
      "**Review** (7 steps, 42s)",
    );
    expect(specToMarkdown('Retries([{status: "passed", at: "12:30", duration: 3}])')).toContain(
      "- ✅ Try 1 · 12:30 · 3s",
    );
  });

  it("read counts and limits as whole numbers", () => {
    const retries = readRetries({ attempts: [{ status: "running" }], limit: 2.5 });
    expect(retries.ok && retriesHeadline(retries.value)).toBe("Try 1 running");
    const agents = readAgents([{ name: "A", steps: 2.5 }]);
    expect(agents.ok && agents.value[0].steps).toBe(null);
  });

  it("treat a supplied null as invalid; only an omitted field gets a default", () => {
    const tried = readHandoff({ asked: "Query", tried: [{ text: "Query failed", status: null }] });
    expect(tried.ok ? "read" : tried.error).toBe(
      "Handoff `tried[0].status` must be done, partial, failed, skipped or in_progress, not null",
    );
    const owner = readAgents([{ name: "Review", status: "waiting", on: null }]);
    expect(owner.ok ? "read" : owner.error).toMatch(
      /^Agents `agents\[0\]\.on` must be .*, not null$/,
    );
    const unowned = readAgents([{ name: "Review", status: "waiting" }]);
    expect(unowned.ok && unowned.value[0].on).toBe(null);
  });

  it("name an object's type and path, and clip a long string, in errors", () => {
    const object = readRetries({ attempts: [{ status: { bad: 1 } }] } as never);
    expect(object.ok ? "read" : object.error).toBe(
      "Retries `attempts[0].status` must be failed, passed or running, not an object",
    );
    const long = readRetries({ attempts: [{ status: "x".repeat(80) }] });
    expect(long.ok ? "read" : long.error).toContain(`not "${"x".repeat(39)}…"`);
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

  it("fail check_ui on a reader error only an interaction reveals, naming it", async () => {
    const load = async () => ({ ok: false as const, error: "none" });
    const checked = await checkSpec(
      '$more = false\nCard("Run", [Toggle($more, "Show results"), $more ? Agents([]) : Agents([{name: "CI"}])])',
      load,
    );
    expect(checked.ok).toBe(false);
    expect(checked.report).toContain("After changing $more:\nAgents needs a list");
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
