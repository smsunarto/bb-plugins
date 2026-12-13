import { describe, expect, test, vi } from "vitest";
import { fingerprint, unifiedDiff } from "./served.ts";
import { captainSession, type CaptainHost } from "../../test/test-host.ts";

const LEAD = "[captain] Captain changed your instructions after this session started";

/** Drop the first line that contains `needle`, and return it. */
function dropLine(text: string, needle: string): { text: string; dropped: string } {
  const lines = text.split("\n");
  const [dropped = ""] = lines.splice(
    lines.findIndex((line) => line.includes(needle)),
    1,
  );
  return { text: lines.join("\n"), dropped };
}

/**
 * Pretend the thread's session was built from older files: the served record
 * holds `edit(today's text)`, as if the files changed after it was served.
 */
function servedEarlier(
  host: CaptainHost,
  threadId: string,
  edit: string | ((text: string) => string),
): string {
  const [row] = host.server.store.servedOf([threadId]);
  if (row === undefined) throw new Error(`nothing served to ${threadId}`);
  const { text, dropped } =
    typeof edit === "string" ? dropLine(row.text, edit) : { text: edit(row.text), dropped: "" };
  expect(text).not.toBe(row.text);
  host.server.store.swapServed(threadId, row.fingerprint, {
    text,
    fingerprint: fingerprint(text),
    servedAt: row.servedAt,
  });
  return dropped;
}

async function setup() {
  const { host, captainId, dispatch, resolveConfig } = await captainSession({
    tasks: [{ key: "BBPLUGINS-1", title: "Render PR images" }],
  });
  const captain = { thread: { id: captainId }, pluginMetadata: { captain: { name: "Plugins" } } };
  /** bb builds a session, or submits a turn: either way `configure` runs. */
  const configure = resolveConfig;
  const crew = async () => {
    const id = await dispatch("BBPLUGINS-1");
    host.updateThread(id, { status: "idle" });
    return {
      id,
      context: { thread: { id, parentThreadId: captainId }, project: { id: "proj_plugins" } },
    };
  };
  const staleCaptain = async (needle = "Captain") => {
    await configure(captain);
    return servedEarlier(host, captainId, needle);
  };
  const staleCrew = async (needle: string, checkServed?: (text: string | undefined) => void) => {
    const thread = await crew();
    await configure(thread.context);
    checkServed?.(host.server.store.servedOf([thread.id])[0]?.text);
    return { id: thread.id, dropped: servedEarlier(host, thread.id, needle) };
  };
  /** Run one pass and return what it sent to these threads. */
  const pass = async (...threadIds: string[]) => {
    const before = host.sent.length;
    await host.server.check.pass();
    return host.sent.slice(before).filter((m) => threadIds.includes(m.threadId));
  };
  return { host, captainId, captain, configure, crew, staleCaptain, staleCrew, pass };
}

describe("instruction change notices", () => {
  test("a live Captain served older captain.md gets one message with the diff, then none", async () => {
    const { captainId, staleCaptain, pass } = await setup();
    const dropped = await staleCaptain("Captain");

    const first = await pass(captainId);
    expect(first).toHaveLength(1);
    expect(first[0]?.mode).toBe("queue-if-active");
    for (const part of [LEAD, "end the turn with no text", "````diff\n@@ ", `\n+${dropped}\n`]) {
      expect(first[0]?.text).toContain(part);
    }
    expect(await pass(captainId)).toEqual([]);
  });

  test("a live crew thread served an older role contract gets one message with the diff, then none", async () => {
    const { captainId, staleCrew, pass } = await setup();
    const { id, dropped } = await staleCrew("Role: Implement", (text) =>
      expect(text).toContain("# Role: Implement"),
    );

    const first = await pass(id, captainId);
    expect(first).toHaveLength(1);
    expect(first[0]?.threadId).toBe(id);
    expect(first[0]?.text).toContain(`\n+${dropped}\n`);
    expect(await pass(id, captainId)).toEqual([]);
  });

  test("a crew thread served an older crew.md is told too", async () => {
    const { captainId, staleCrew, pass } = await setup();
    const { id, dropped } = await staleCrew("You are crew");
    const sent = await pass(id, captainId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(`+${dropped}`);
  });

  test("a new thread's first configure and unchanged files send nothing", async () => {
    const { captainId, captain, configure, crew, pass } = await setup();
    await configure(captain);
    const thread = await crew();
    await configure(thread.context);
    expect(await pass(captainId, thread.id)).toEqual([]);
    expect(await pass(captainId, thread.id)).toEqual([]);
  });

  test("a later turn's configure keeps the first served text, so the change is still told", async () => {
    const { captainId, captain, configure, staleCaptain, pass } = await setup();
    const dropped = await staleCaptain("Captain");
    // The next turn re-runs configure against today's files; the session still holds the old text.
    await configure(captain);
    const sent = await pass(captainId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(`+${dropped}`);
  });

  test("a failed send is retried on the next pass, and sent once", async () => {
    const { host, captainId, staleCaptain, pass } = await setup();
    await staleCaptain();
    host.sendFails.add(captainId);
    expect(await pass(captainId)).toEqual([]);
    host.sendFails.delete(captainId);
    expect(await pass(captainId)).toHaveLength(1);
    expect(await pass(captainId)).toEqual([]);
  });

  test("an archived crew thread is skipped", async () => {
    const { host, captainId, staleCrew, pass } = await setup();
    const { id } = await staleCrew("Role: Implement");
    host.updateThread(id, { archivedAt: 5_000 });
    expect(await pass(id, captainId)).toEqual([]);
  });

  test("a Captain archived through bb is skipped, though its Captain row is still live", async () => {
    const { host, captainId, staleCaptain, staleCrew, pass } = await setup();
    await staleCaptain();
    const { id } = await staleCrew("Role: Implement");
    // Plain bb archival, not `bb captain archive`: the store's Captain row stays live.
    host.updateThread(captainId, { archivedAt: 5_000 });
    expect(host.server.store.liveCaptains().map((row) => row.threadId)).toContain(captainId);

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
    expect(
      host.logs().some((entry) => JSON.stringify(entry).includes("no value for {{change}}")),
    ).toBe(true);
    expect(await pass(captainId)).toHaveLength(1);
    expect(await pass(captainId)).toEqual([]);
  });

  test("a rewrite larger than its diff sends the full new text instead", async () => {
    const { host, captainId, captain, configure, pass } = await setup();
    await configure(captain);
    servedEarlier(host, captainId, () => "An entirely different text.");
    const [sent] = await pass(captainId);
    expect(sent?.text).toContain("full new text");
    expect(sent?.text).not.toContain("````diff");
    expect(sent?.text).toContain('You are the "Plugins" Captain');
  });
});

describe("unifiedDiff", () => {
  test("no change is an empty diff", () => {
    expect(unifiedDiff("a\nb", "a\nb")).toBe("");
  });

  test("a changed line shows as a removal then an addition, with context", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9";
    expect(unifiedDiff(before, before.replace("5", "five"), 2)).toBe(
      "@@ -3,5 +3,5 @@\n 3\n 4\n-5\n+five\n 6\n 7",
    );
  });

  test("distant changes get separate hunks", () => {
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
