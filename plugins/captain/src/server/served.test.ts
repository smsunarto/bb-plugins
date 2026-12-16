import { describe, expect, test, vi } from "vitest";
import { fingerprint, unifiedDiff } from "./served.ts";
import { captainSession, type CaptainHost } from "../../test/test-host.ts";

const LEAD = "[captain] Captain changed your instructions after this session started";

/**
 * Pretend the thread's session was built from older files: the served record
 * holds `edit(today's text)`, as if the files changed after it was served.
 */
function servedEarlier(
  host: CaptainHost,
  threadId: string,
  edit: string | ((t: string) => string),
): string {
  const [row] = host.server.store.servedOf([threadId]);
  if (row === undefined) throw new Error(`nothing served to ${threadId}`);
  const lines = row.text.split("\n");
  const idx = typeof edit === "string" ? lines.findIndex((l) => l.includes(edit)) : -1;
  const dropped = typeof edit === "string" ? (lines.splice(idx, 1)[0] ?? "") : "";
  const text = typeof edit === "string" ? lines.join("\n") : edit(row.text);
  expect(text).not.toBe(row.text);
  host.server.store.swapServed(threadId, row.fingerprint, {
    text,
    fingerprint: fingerprint(text),
    servedAt: row.servedAt,
  });
  return dropped;
}

async function setup() {
  const s = await captainSession({ tasks: ["BBPLUGINS-1"] });
  const { host, captainId, dispatch, resolveConfig: configure } = s;
  const captain = { thread: { id: captainId }, pluginMetadata: { captain: { name: "Plugins" } } };
  const crew = async () => {
    const id = await dispatch("BBPLUGINS-1");
    host.updateThread(id, { status: "idle" });
    return {
      id,
      context: { thread: { id, parentThreadId: captainId }, project: { id: "proj_plugins" } },
    };
  };
  return {
    host,
    captainId,
    captain,
    /** bb builds a session, or submits a turn: either way `configure` runs. */
    configure,
    crew,
    staleCaptain: async (needle = "Captain") => (
      await configure(captain),
      servedEarlier(host, captainId, needle)
    ),
    staleCrew: async (needle: string, check?: (text: string | undefined) => void) => {
      const t = await crew();
      await configure(t.context);
      check?.(host.server.store.servedOf([t.id])[0]?.text);
      return { id: t.id, dropped: servedEarlier(host, t.id, needle) };
    },
    /** Run one pass and return what it sent to these threads. */
    pass: async (...ids: string[]) => {
      const before = host.sent.length;
      await host.server.check.pass();
      return host.sent.slice(before).filter((m) => ids.includes(m.threadId));
    },
  };
}

describe("instruction change notices", () => {
  test("a live Captain served older captain.md gets one message with the diff, then none", async () => {
    const { captainId, staleCaptain, pass } = await setup();
    const dropped = await staleCaptain("Captain");
    const first = await pass(captainId);
    expect([first.length, first[0]?.mode]).toEqual([1, "queue-if-active"]);
    for (const part of [LEAD, "end the turn with no text", "````diff\n@@ ", `\n+${dropped}\n`])
      expect(first[0]?.text).toContain(part);
    expect(await pass(captainId)).toEqual([]);
  });

  test.each([
    ["role contract", "Role: Implement", true],
    ["crew.md", "You are crew", false],
  ] as const)(
    "a live crew thread served an older %s gets one diff message, then none",
    async (_label, needle, checkRole) => {
      const { captainId, staleCrew, pass } = await setup();
      const { id, dropped } = await staleCrew(
        needle,
        checkRole ? (t) => expect(t).toContain("# Role: Implement") : undefined,
      );
      const first = await pass(id, captainId);
      expect([first.length, first[0]?.threadId]).toEqual([1, id]);
      expect(first[0]?.text).toContain(checkRole ? `\n+${dropped}\n` : `+${dropped}`);
      expect(await pass(id, captainId)).toEqual([]);
    },
  );

  test("unchanged configure sends nothing, and a later turn's configure keeps the first served text", async () => {
    const { host, captainId, captain, configure, crew, pass } = await setup();
    await configure(captain);
    const thread = await crew();
    await configure(thread.context);
    expect(await pass(captainId, thread.id)).toEqual([]);
    expect(await pass(captainId, thread.id)).toEqual([]);

    const dropped = servedEarlier(host, captainId, "Captain");
    // The next turn re-runs configure against today's files; the session still holds the old text.
    await configure(captain);
    const sent = await pass(captainId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(`+${dropped}`);
  });

  test("a failed send is retried once, and a rewrite larger than its diff sends the full new text", async () => {
    const s1 = await setup();
    await s1.staleCaptain();
    s1.host.sendFails.add(s1.captainId);
    expect(await s1.pass(s1.captainId)).toEqual([]);
    s1.host.sendFails.delete(s1.captainId);
    expect(await s1.pass(s1.captainId)).toHaveLength(1);
    expect(await s1.pass(s1.captainId)).toEqual([]);

    const s2 = await setup();
    await s2.configure(s2.captain);
    servedEarlier(s2.host, s2.captainId, () => "An entirely different text.");
    const [sent] = await s2.pass(s2.captainId);
    expect(sent?.text).toContain("full new text");
    expect(sent?.text).not.toContain("````diff");
    expect(sent?.text).toContain('You are the "Plugins" Captain');
  });

  test("archived crew and bb-archived Captains are skipped until unarchived", async () => {
    const { host, captainId, staleCaptain, staleCrew, pass } = await setup();
    await staleCaptain();
    const { id } = await staleCrew("Role: Implement");
    // Plain bb archival, not `bb captain archive`: the store's Captain row stays live.
    host.updateThread(captainId, { archivedAt: 5_000 });
    expect(host.server.store.liveCaptains().map((r) => r.threadId)).toContain(captainId);
    host.updateThread(id, { archivedAt: 5_000 });
    expect(await pass(captainId, id)).toEqual([]);
    host.updateThread(id, { archivedAt: null });
    expect((await pass(captainId, id)).map((m) => m.threadId)).toEqual([id]);
    host.updateThread(captainId, { archivedAt: null });
    expect((await pass(captainId, id)).map((m) => m.threadId)).toEqual([captainId]);
  });

  test("a template that fails to render claims nothing, so the repaired template sends once", async () => {
    const { host, captainId, staleCaptain, pass } = await setup();
    await staleCaptain();
    const fp = () => host.server.store.servedOf([captainId])[0]?.fingerprint;
    const staleFp = fp();
    const files = host.server.files;
    const read = files.read.bind(files);
    // An unresolved placeholder: the template is filled without its `change` value.
    const broken = vi
      .spyOn(files, "read")
      .mockImplementation((name, vars) =>
        name === "instructions-changed" ? read(name, { form: "diff" }) : read(name, vars),
      );
    expect(await pass(captainId)).toEqual([]);
    expect(fp()).toBe(staleFp);
    broken.mockRestore();
    expect(host.logs().some((e) => JSON.stringify(e).includes("no value for {{change}}"))).toBe(
      true,
    );
    expect(await pass(captainId)).toHaveLength(1);
    expect(await pass(captainId)).toEqual([]);
  });
});

describe("unifiedDiff", () => {
  test("handles unchanged, single-line context, and distant separate hunks", () => {
    expect(unifiedDiff("a\nb", "a\nb")).toBe("");
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9";
    expect(unifiedDiff(before, before.replace("5", "five"), 2)).toBe(
      "@@ -3,5 +3,5 @@\n 3\n 4\n-5\n+five\n 6\n 7",
    );
    const lines = Array.from({ length: 20 }, (_, i) => String(i));
    const diff = unifiedDiff(
      lines.join("\n"),
      lines.with(1, "one").with(18, "eighteen").join("\n"),
      1,
    );
    expect(diff.match(/^@@/gmu)).toHaveLength(2);
    expect(diff).toContain("@@ -1,3 +1,3 @@");
    expect(diff).toContain("@@ -18,3 +18,3 @@");
  });
});

test("Captain budget, access routing and self-contained continuation", async () => {
  const { host, captain, configure, captainId } = await setup();
  await configure(captain);
  const files = host.server.files;
  const body = files.read("captain", { name: "Captain", drive: "Drive" });
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(14000);
  expect(body.trim().split("\n").length).toBeLessThanOrEqual(90);
  expect(host.server.store.servedOf([captainId])[0]?.text).toContain("captain-access");
  expect(body).not.toContain("--steps-file");
  expect(files.read("continuation", { name: "Captain", source: "previous" })).toMatch(
    /previous.*NOTES.md.*bb captain status --all/u,
  );
});
