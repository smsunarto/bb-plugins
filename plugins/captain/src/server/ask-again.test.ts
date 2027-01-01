import { describe, expect, test } from "vite-plus/test";
import type { AskItem } from "../core/queue.ts";
import { captainSession, expectCliOk, openStoredAsk, writeDrive } from "../../test/test-host.ts";

/** What `bb captain ask` refuses because the banner has it, and what asking again changes. */

const KEY = "BBP-1";
const TITLE = "Pick the cache";
const DETAIL = "Builds re-download deps.";
const options = (...labels: string[]) => labels.flatMap((label) => ["--option", label]);
const ask = (labels: string[], detail = DETAIL, ...extra: string[]) => [
  "ask",
  TITLE,
  "--task",
  KEY,
  ...options(...labels),
  "--detail",
  detail,
  ...extra,
];

async function session() {
  const s = await captainSession({ tasks: [{ key: KEY, title: "Cache" }] });
  const { host, captainId, rpc } = s;
  /** What the banner reads. */
  const banner = async () => (await rpc<{ items: AskItem[] }>("asks", { captainId })).items;
  const file = (name: string, content: string) => writeDrive(host, captainId, name, content);
  const stored = (over: Parameters<typeof openStoredAsk>[2]) =>
    openStoredAsk(
      host.server.store,
      captainId,
      { kind: "decision", text: TITLE, detail: DETAIL, ...over },
      host.tasks.tasks,
    );
  const nothingAsked = async () => {
    expect(await banner()).toEqual([]);
    expect(host.tasks.comments).toEqual([]);
    expect(host.pushes).toEqual([]);
  };
  host.pushes.length = 0;
  return {
    ...s,
    banner,
    file,
    stored,
    nothingAsked,
    record: (id = "a1") => host.server.store.ask(id),
  };
}

describe("asking again under a title that is still open", () => {
  const REPLACED = "The Captain replaced this question with a newer one.";

  test("what still comes for the old question is refused, and changes nothing", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    expectCliOk(await s.as(ask(["Redis", "Disk"])));
    const [before, next] = [s.record("a1"), s.record("a2")];
    const row = { captainId: s.captainId, key: "ask:a1" };
    for (const [method, input] of [
      ["resolveAsk", { askId: "a1", answer: "SQLite" }],
      ["resolveAsk", { askId: "a1", answer: "Redis" }],
      ["resolveAsk", { askId: "a1", answer: "Superseded" }],
      ["dismiss", row],
      ["defer", { ...row, action: "later" }],
      ["defer", { ...row, action: "skip" }],
    ] as const)
      await expect(s.rpc(method, input), method).rejects.toThrow(REPLACED);
    expect([s.record("a1"), s.record("a2")]).toEqual([before, next]);
    expect(s.host.sent).toEqual([]);
  });
});
