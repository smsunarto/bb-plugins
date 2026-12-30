import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import type { AskItem } from "../contract/queue.ts";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  openStoredAsk,
  png,
  writeDrive,
} from "../../test/test-host.ts";
import { bannerButtonBlockers } from "./asks.ts";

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

type Session = Awaited<ReturnType<typeof session>>;
const LATER = "Remind me later";

describe("a choice that repeats a banner button", () => {
  test.each([
    ["Later", LATER],
    ["LATER…", LATER],
    ["later...", LATER],
    ["Remind me later", LATER],
    ["Remind  me later.", LATER],
    ["Not now", LATER],
    ["snooze", LATER],
    ["Other", "Other…"],
    ["Other…", "Other…"],
    ["Other ...", "Other…"],
    ["Dismiss.", "Dismiss"],
    ["dismiss | Take it off", "Dismiss"],
  ])("%s is refused, naming it and the button, and nothing is written", async (choice, button) => {
    const s = await session();
    const label = choice.split("|")[0]!.trim();
    expectCliRefused(
      await s.as(ask(["Redis", choice, "SQLite"])),
      "refused: 1 blocker\n",
      `choice ${JSON.stringify(label)} repeats the banner's own ${button} button`,
      /fix: run the same command without --option \S/u,
    );
    await s.nothingAsked();
  });

  test.each(["Later today", "Another", "Dismiss all", "Snooze CI", "Not now, EU"])(
    "%s is a choice of its own",
    async (choice) => {
      const s = await session();
      expectCliOk(await s.as(ask(["Redis", choice])));
    },
  );

  test("the fix names each choice to leave out, and leaving them out works", async () => {
    const s = await session();
    const { stderr } = expectCliRefused(
      await s.as(ask(["Grant", "Other", "Deny", "Not now | Tomorrow", "Later"])),
    );
    expect(stderr).toContain(
      'fix: run the same command without --option Other and --option "Not now" and --option Later\n',
    );
    expectCliOk(await s.as(ask(["Grant", "Deny"])));
  });

  test("with fewer than two choices left, it says how to ask instead", async () => {
    const s = await session();
    for (const labels of [
      ["Done", "Later"],
      ["Later", "Dismiss"],
      // Equal or empty choices are no real ones.
      ["Redis", "redis", "Later"],
      ["Redis", "", "Later"],
    ]) {
      const { stderr } = expectCliRefused(await s.as(ask(labels)));
      expect(stderr).toContain("bb captain post <text> --kind blocker --url <https-url>");
      expect(stderr).toContain("give another real choice");
      expect(stderr).not.toContain("run the same command");
    }
    await s.nothingAsked();
  });

  test("every error shows at once, and no image is stored", async () => {
    const s = await session();
    s.host.harness.inspection.sdk.stub("files.read", async ({ path }: { path: string }) => ({
      path,
      sha256: "",
      sizeBytes: png().length,
      contentEncoding: "base64",
      content: png().toString("base64"),
    }));
    const images = () =>
      s.host.bb.storage.database().prepare("SELECT id FROM item_images").all().length;
    const withImage = "Look:\n\n![After](/shots/after.png)";
    // An older question on another task is no reason to let the choice through.
    s.host.addTask("BBP-2");
    s.stored({ options: ["Redis", "SQLite", "Later"] });
    const on = (task: string, labels: string[]) => ask(labels, withImage).with(3, task);
    const { stderr } = expectCliRefused(
      await s.as(on("BBP-99", ["Redis", "Keep it in memory", "Later"])),
      "refused: 3 blockers",
      "is 17 columns",
      'choice "Later" repeats',
    );
    expect(stderr).toContain("BBP-99");
    const access = [...on("BBP-99", ["Redis", "Later"]).slice(0, -1), " "];
    const link = ["--kind", "access", "--url", "http://example.com/", "--steps-file", "-"];
    expectCliRefused(
      await s.as([...access, ...link]),
      "refused: 5 blockers",
      "an ask needs detail",
      'choice "Later" repeats',
      "https://",
      "cannot read stdin",
      "BBP-99",
    );
    expectCliRefused(await s.as(on("BBP-2", ["Redis", "SQLite", "Later"])), "--option Later");
    s.host.tasks.failing.add("getTaskByKey");
    expectCliRefused(await s.as(on("BBP-2", ["Redis", "SQLite", "Later"])), "--option Later");
    s.host.tasks.failing.clear();
    expect(images()).toBe(0);
    expectCliOk(await s.as(on("BBP-2", ["Redis", "SQLite"])));
    expect(images()).toBe(1);
  });

  test("a very long choice is checked at once", () => {
    const started = performance.now();
    expect(bannerButtonBlockers([`${". ".repeat(500_000)}a`, "Redis"])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("a question asked before this rule reads, reruns and answers; new choices follow the rule", async () => {
    const s = await session();
    s.stored({ options: ["Done", "Later"] });
    expect(expectCliOk(await s.as(ask(["Done", "Later"]))).stdout).toContain("a1  exists");
    expectCliRefused(await s.as(ask(["Later", "Done"])), 'choice "Later" repeats');
    expectCliRefused(await s.as(ask(["Done", "Later"], "Other.")), 'choice "Later" repeats');
    expect(await s.banner()).toMatchObject([{ options: ["Done", "Later"] }]);
    expect(await s.rpc("resolveAsk", { askId: "a1", answer: "Later" })).toMatchObject({
      state: "answered",
    });
  });

  test("a plan's fixed choices are unaffected, and a choice step follows the rule", async () => {
    const s = await session();
    const plan = s.file("plan.md", "# Plan\n");
    expectCliOk(
      await s.as(["ask", "Approve it", "--kind", "plan", "--task", KEY, "--plan-file", plan]),
    );
    const steps = (...choices: string[]) =>
      s.file(
        "steps.json",
        JSON.stringify([{ title: "Region", action: { kind: "choice", options: choices } }]),
      );
    const guided = (path: string) =>
      s.as(["ask", "Set it up", "--kind", "access", "--detail", "d", "--steps-file", path]);
    expectCliRefused(
      await guided(steps("EU", "Later")),
      `step 1's choice "Later" repeats the banner's own ${LATER} button`,
    );
    // Its banner has no Other… button.
    expectCliOk(await guided(steps("EU", "Other")));
  });
});

describe("asking again under a title that is still open", () => {
  const REPLACED = "The Captain replaced this question with a newer one.";

  test.each(["decision", "access", "improve"])(
    "a %s question that says something else is replaced by a new one",
    async (kind) => {
      const s = await session();
      const again = (labels: string[], detail = DETAIL) =>
        s.as(ask(labels, detail, "--kind", kind));
      expectCliOk(await again(["Redis | Fast", "SQLite"]));
      const same = expectCliOk(await again(["Redis | Fast", "SQLite"]));
      expect([same.stdout.split("  ")[1], same.stderr]).toEqual(["exists", ""]);

      const changes: [string[], string?][] = [
        [["Redis | Fast", "Disk"]],
        [["Disk", "Redis | Fast"]],
        [["Disk", "Redis | Slow"]],
        [["Disk", "Redis | Slow"], "Other words."],
      ];
      for (const [index, [labels, detail]] of changes.entries()) {
        const [old, id] = [`a${index + 1}`, `a${index + 2}`];
        const seen = s.host.rpcInvalidations().length;
        const { stdout, stderr } = expectCliOk(await again(labels, detail));
        expect(stdout).toBe(`${id}  open  ${kind}  ${KEY}  ${TITLE}\n`);
        expect(stderr).toBe(`note: ${id} open, replaces ${old}\n`);
        // The banner alone refreshes, once.
        expect(s.host.rpcInvalidations().slice(seen).flat()).toEqual([`asks:${s.captainId}`]);
        expect(await s.banner()).toMatchObject([
          { id, options: labels.map((label) => label.split(" |")[0]), detail: detail ?? DETAIL },
        ]);
        expect(s.record(old)).toMatchObject({ answer: "Superseded", answeredBy: "captain" });
        expect(s.host.tasks.comments.at(-1)!.body).toContain(`(${id}, replaces ${old})`);
      }
      // Closing one wakes nobody and leaves nothing to deliver.
      expect(s.host.sent).toEqual([]);
      expect(s.host.server.store.undeliveredAnswers()).toEqual([]);
    },
  );

  test("the JSON names the question it replaces", async () => {
    const s = await session();
    await s.as(ask(["Redis", "SQLite"]));
    const { json } = await s.asJson(ask(["Redis", "Disk"]));
    expect(json.results).toMatchObject([{ id: "a2", state: "open", replaces: "a1" }]);
  });

  test("an access question asked again without choices has none; without a link it keeps its own", async () => {
    const s = await session();
    const access = (labels: string[], ...extra: string[]) =>
      s.as(ask(labels, DETAIL, "--kind", "access", ...extra));
    expectCliOk(await access(["Grant", "Deny"], "--url", "https://example.dev/1"));
    expectCliOk(await access([]));
    expect(await s.banner()).toMatchObject([
      { id: "a2", options: [], link: { url: "https://example.dev/1" } },
    ]);
    expect(expectCliOk(await access([])).stdout).toContain("a2  exists");
    expectCliOk(await access([], "--url", "https://example.dev/2"));
    expect(await s.banner()).toMatchObject([{ id: "a3", link: { url: "https://example.dev/2" } }]);
  });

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

  test("a rerun that breaks a rule leaves the open question", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    expectCliRefused(await s.as(ask(["Redis", "Keep it in memory"])), "is 17 columns");
    expectCliRefused(
      await s.as(ask(["Redis", `Disk | ${"x".repeat(121)}`])),
      "option 2's detail is not one line",
    );
    expect(await s.banner()).toMatchObject([{ id: "a1", options: ["Redis", "SQLite"] }]);
  });

  test("one the user put off stays put off, with no push, and the output says until when", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    const until = s.host.now() + 3_600_000;
    await s.rpc("defer", { captainId: s.captainId, key: "ask:a1", action: "later", until });
    const pushes = s.host.pushes.length;
    const again = ask(["Redis", "Disk"]);
    expect(expectCliOk(await s.as(again)).stderr).toBe(
      `note: a2 open, replaces a1; the user put it off, so they see it at ${new Date(until).toISOString()}\n`,
    );
    expect(await s.banner()).toMatchObject([{ id: "a2", snoozedUntil: until }]);
    expect(s.host.pushes).toHaveLength(pushes);
    s.host.setNow(until + 1);
    expectCliOk(await s.as(again));
    expect(s.host.pushes).toHaveLength(pushes + 1);
  });

  test("another plan replaces the old one, which approves nothing", async () => {
    const s = await session();
    const plan = (words: string) =>
      s.as([
        "ask",
        "Approve it",
        "--kind",
        "plan",
        "--task",
        KEY,
        "--plan-file",
        s.file("plan.md", words),
      ]);
    expectCliOk(await plan("One.\n"));
    expect(expectCliOk(await plan("One.\n")).stdout).toContain("a1  exists");
    expect(expectCliOk(await plan("Two.\n")).stderr).toBe("note: a2 open, replaces a1\n");
    expect(await s.banner()).toMatchObject([{ id: "a2", detail: "Two.\n" }]);
    await expect(s.rpc("resolveAsk", { askId: "a1", answer: "Approve" })).rejects.toThrow(REPLACED);
    // The Captain still answers no plan question of its own.
    for (const answer of ["Approve", "Replaced"])
      expectCliRefused(
        await s.as(["ask", "resolve", "a2", "--answer", answer]),
        "only the user approves a plan",
      );
    expect(s.record("a2")?.answer).toBeNull();
  });

  test("other steps start over, also from a plain question; the same steps keep their progress", async () => {
    const s = await session();
    const steps = (...titles: string[]) => [
      "--steps-file",
      s.file(
        "steps.json",
        JSON.stringify(titles.map((title) => ({ title, action: { kind: "confirm" } }))),
      ),
    ];
    const guided = (detail: string, ...extra: string[]) =>
      s.as(["ask", "Set it up", "--kind", "access", "--detail", detail, ...extra]);
    expectCliOk(await guided("d", "--url", "https://example.dev/"));
    expectCliOk(await guided("d", ...steps("One", "Two")));
    expect(s.record("a2")).toMatchObject({ link: null, steps: [{ title: "One" }, {}] });
    const move = { at: 1, mark: { index: 0, outcome: { kind: "done" } } };
    await s.rpc("moveSteps", { askId: "a2", ...move });

    expectCliOk(await guided("Other words.", ...steps("One", "Two")));
    expect(await s.banner()).toMatchObject([{ id: "a3", stepProgress: { at: 1 } }]);
    for (const [method, input] of [
      ["moveSteps", { askId: "a2", ...move }],
      ["finishSteps", { askId: "a2" }],
    ] as const)
      await expect(s.rpc(method, input)).rejects.toThrow(REPLACED);

    expectCliOk(await guided("Other words.", ...steps("One", "Three")));
    expect(s.record("a4")?.stepProgress).toBeNull();
    expectCliOk(await guided("Other words."));
    expect(s.record("a5")?.steps).toBeNull();
  });

  test.each([
    ["answers", "resolveAsk", { askId: "a1", answer: "Redis" }, 'the user answered a1 "Redis"'],
    ["dismisses", "dismiss", { key: "ask:a1" }, "the user dismissed a1, which means not now,"],
  ])(
    "when the user %s it while the command runs, nothing is asked",
    async (_, method, input, why) => {
      const s = await session();
      const path = s.file("why.md", DETAIL);
      const { sdk } = s.host.harness.inspection;
      const again = (label: string, task = KEY) => [
        "ask",
        TITLE,
        "--task",
        task,
        ...options("Redis", label),
        "--detail-file",
        path,
      ];
      const read = (during: () => Promise<unknown> = async () => {}) =>
        sdk.stub("files.read", async () => {
          await during();
          return { path, sha256: "", sizeBytes: 1, contentEncoding: "utf8", content: DETAIL };
        });
      const byUser = () =>
        s.rpc(method, method === "resolveAsk" ? input : { captainId: s.captainId, ...input });
      read();
      expectCliOk(await s.as(again("SQLite")));
      read(byUser);
      expectCliRefused(
        await s.as(again("Disk")),
        `${why} while this command ran, so nothing was asked`,
        "bb captain ask show a1",
      );
      expect(s.record()).toMatchObject({ options: ["Redis", "SQLite"], answeredBy: "user" });
      expect(s.record("a2")).toBeNull();
      // Read, the answer no longer holds a new question back.
      read();
      expect(expectCliOk(await s.as(again("Disk"))).stdout).toContain("a2  open");

      // A command older than a newer question under the title leaves that one alone.
      read(async () => {
        await s.rpc("resolveAsk", { askId: "a2", answer: "Disk" });
        s.stored({ options: ["New", "Newer"] });
      });
      expectCliRefused(await s.as(again("Stale")), 'the user answered a2 "Disk"');
      expect(s.record("a3")).toMatchObject({ options: ["New", "Newer"], answer: null });

      // The same when another command replaced what this one meant to.
      read(async () => {
        const next = s.host.server.store.openAsk({ ...s.record("a3")!, askedAt: 1 });
        s.host.server.store.answerAsk("a3", "Superseded", "captain", 2, { delivered: true });
        s.host.server.store.answerAsk(next.id, "New", "user", 3);
      });
      expectCliRefused(
        await s.as(again("Stale")),
        "the Captain replaced a3 while this command ran",
      );
      expect(await s.banner()).toMatchObject([{ id: "a4", answer: "New" }]);

      // An answer to the same title on another task is no answer to this one.
      s.host.addTask("BBP-2");
      s.stored({ options: ["New", "Newer"] });
      read(() => s.rpc("resolveAsk", { askId: "a5", answer: "New" }));
      expect(expectCliOk(await s.as(again("Disk", "BBP-2"))).stdout).toContain("a6  open");
    },
  );
});

describe("the user closes a question while its command still tells of it", () => {
  test.each([
    [
      "answers",
      (s: Session) => s.rpc("resolveAsk", { askId: "a1", answer: "Redis" }),
      "answered",
      "Redis",
    ],
    [
      "dismisses",
      (s: Session) => s.rpc("dismiss", { captainId: s.captainId, key: "ask:a1" }),
      "dismissed",
      "Dismissed",
    ],
  ] as const)("the user %s it", async (_, close, state, shown) => {
    const line = `a1  ${state}  decision  ${KEY}  ${shown}\n`;
    // While the comment is on its way: then no push goes out.
    const s = await session();
    s.host.tasks.onComment = async (body) => {
      if (body.startsWith("Asked:")) await close(s);
    };
    expect(expectCliOk(await s.as(ask(["Redis", "SQLite"]))).stdout).toBe(line);
    expect(s.host.pushes).toEqual([]);

    // While the push is.
    const t = await session();
    t.host.pushes.push = (...sent) => {
      void close(t);
      return Array.prototype.push.apply(t.host.pushes, sent);
    };
    expect(expectCliOk(await t.as(ask(["Redis", "SQLite"]))).stdout).toBe(line);
  });

  test("put off while the comment is on its way, it sends no push and says so", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    const pushes = s.host.pushes.length;
    const until = s.host.now() + 3_600_000;
    s.host.tasks.onComment = () =>
      s.rpc("defer", { captainId: s.captainId, key: "ask:a2", action: "later", until });
    expect(expectCliOk(await s.as(ask(["Redis", "Disk"]))).stderr).toContain(
      `they see it at ${new Date(until).toISOString()}`,
    );
    expect(s.host.pushes).toHaveLength(pushes);
  });
});

test("ask --help and the Captain's instructions name the buttons that are always there", async () => {
  const s = await session();
  expect((await s.as(["ask", "--help"])).stdout.replace(/\s+/gu, " ")).toContain(
    "Remind me later, Other… and Dismiss are always there, so never offer one",
  );
  expect(readFileSync(new URL("../../instructions/captain.md", import.meta.url), "utf8")).toContain(
    "Each already has Remind me later, Other… and Dismiss",
  );
});
