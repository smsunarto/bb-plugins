import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { AskItem } from "../contract/queue.ts";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  openStoredAsk,
  png,
  writeDrive,
} from "../../test/test-host.ts";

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
    const refused = expectCliRefused(await s.as(ask(["Redis", choice, "SQLite"])));
    expect(refused.stderr).toBe(
      `captain ask refused: 1 blocker\n  choice ${JSON.stringify(label)} repeats the banner's own ${button} button; ` +
        `fix: bb captain ask '${TITLE}' --kind decision --task ${KEY} --option Redis --option SQLite --detail '${DETAIL}'\n`,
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

  test("the fix keeps every other flag and each choice's explanation, and works as printed", async () => {
    const s = await session();
    const extra = ["--kind", "access", "--url", "https://example.dev/a?b=1&c=2", "--bb-browser"];
    const labels = ["Grant | It's the team's", "Other", "Deny", "Later"];
    const { stderr } = expectCliRefused(await s.as(ask(labels, DETAIL, ...extra)));
    expect(stderr).toContain(
      `choice "Other" repeats the banner's own Other… button and "Later" repeats the banner's own ${LATER} button`,
    );
    const words = [
      ...stderr
        .split("fix: bb captain ")[1]!
        .trim()
        .matchAll(/'(?:[^']|'\\'')*'|\S+/gu),
    ];
    const argv = words.map(([word]) =>
      word.replaceAll("'\\''", "\0").replaceAll("'", "").replaceAll("\0", "'"),
    );
    expectCliOk(await s.as(argv));
    expect(await s.banner()).toMatchObject([
      {
        askKind: "access",
        options: ["Grant", "Deny"],
        optionDetails: ["It's the team's", null],
        link: { url: "https://example.dev/a?b=1&c=2", bbBrowser: true },
      },
    ]);
  });

  test("with fewer than two choices left, it says how to ask instead", async () => {
    const s = await session();
    for (const labels of [
      ["Done", "Later"],
      ["Later", "Dismiss"],
    ]) {
      const { stderr } = expectCliRefused(await s.as(ask(labels)));
      expect(stderr).toContain("bb captain post <text> --kind blocker --url <https-url>");
      expect(stderr).toContain("give another real choice");
      expect(stderr).not.toContain("fix: bb captain ask");
    }
    await s.nothingAsked();
  });

  test("it is refused before the detail's images are stored", async () => {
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
    expectCliRefused(await s.as(ask(["Redis", "SQLite", "Later"], withImage)));
    expect(images()).toBe(0);
    // An older question on another task is no reason to let the choice through.
    s.host.addTask("BBP-2");
    s.stored({ options: ["Redis", "SQLite", "Later"] });
    const elsewhere = ask(["Redis", "SQLite", "Later"], withImage).with(3, "BBP-2");
    expectCliRefused(
      await s.as(elsewhere),
      `fix: bb captain ask '${TITLE}' --kind decision --task BBP-2 --option Redis --option SQLite --detail`,
    );
    // Nor is a task that cannot be read.
    expectCliRefused(await s.as(elsewhere.with(3, "BBP-99")), "BBP-99");
    s.host.tasks.failing.add("getTaskByKey");
    const { stderr } = expectCliRefused(await s.as(elsewhere), "1 blocker");
    expect(stderr).not.toContain("ask again without");
    s.host.tasks.failing.clear();
    expect(images()).toBe(0);
    expectCliOk(await s.as(ask(["Redis", "SQLite"], withImage).with(3, "BBP-2")));
    expect(images()).toBe(1);
  });

  test("a question asked before this rule reads, reruns and answers; new choices follow the rule", async () => {
    const s = await session();
    s.stored({ options: ["Done", "Later"] });
    expect(expectCliOk(await s.as(ask(["Done", "Later"]))).stdout).toContain("a1  exists");
    expectCliRefused(await s.as(ask(["Later", "Done"])), 'choice "Later" repeats');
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
  test.each(["decision", "access", "improve"])(
    "a %s question takes new choices and a new order, and says so",
    async (kind) => {
      const s = await session();
      const again = (...labels: string[]) => s.as(ask(labels, DETAIL, "--kind", kind));
      expectCliOk(await again("Redis | Fast", "SQLite"));
      const pushes = s.host.pushes.length;

      const updated = expectCliOk(await again("Postgres | Shared", "Redis | Fast"));
      expect(updated.stdout).toBe(`a1  updated  ${kind}  ${KEY}  ${TITLE}\n`);
      expect(updated.stderr).toBe(
        'note: a1 was already open, and now has the choices "Postgres", "Redis"\n',
      );
      expect(await s.banner()).toMatchObject([
        { id: "a1", options: ["Postgres", "Redis"], optionDetails: ["Shared", "Fast"] },
      ]);
      expect(s.invalidations()).toContain(`asks:${s.captainId}`);

      // The first choice is the recommended one, so an order alone counts.
      expect((await again("Redis | Fast", "Postgres | Shared")).stdout).toContain("a1  updated");
      expect(await s.banner()).toMatchObject([
        { options: ["Redis", "Postgres"], optionDetails: ["Fast", "Shared"] },
      ]);
      const same = expectCliOk(await again("Redis | Fast", "Postgres | Shared"));
      expect([same.stdout.split("  ")[1], same.stderr]).toEqual(["exists", ""]);
      expect(s.host.pushes).toHaveLength(pushes);
    },
  );

  test("an access question asked again without choices has none, and says so", async () => {
    const s = await session();
    const again = (...labels: string[]) => s.as(ask(labels, DETAIL, "--kind", "access"));
    expectCliOk(await again("Grant", "Deny"));
    expect(expectCliOk(await again()).stderr).toBe(
      "note: a1 was already open, and now has no choices\n",
    );
    expect(await s.banner()).toMatchObject([{ options: [] }]);
  });

  test("new choices pass the rules of a new question, or nothing changes", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    expectCliRefused(await s.as(ask(["Redis", "Keep it in memory"])), "is 17 columns");
    expectCliRefused(
      await s.as(ask(["Redis", `Disk | ${"x".repeat(121)}`])),
      "option 2's detail is not one line",
    );
    expect(await s.banner()).toMatchObject([{ options: ["Redis", "SQLite"] }]);
  });

  test("new choices on a question the user put off say when they see it", async () => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis", "SQLite"])));
    const until = s.host.now() + 3_600_000;
    await s.rpc("defer", { captainId: s.captainId, key: "ask:a1", action: "later", until });
    expect(expectCliOk(await s.as(ask(["Redis", "Disk"]))).stderr).toContain(
      `the user put it off, so they see it at ${new Date(until).toISOString()}`,
    );
    expect(await s.banner()).toMatchObject([{ snoozedUntil: until }]);
  });

  test.each([
    ["detail", ask(["Redis", "Disk"], "Other words."), "detail"],
    ["explanation", ask(["Redis | Slow", "SQLite"]), 'explanation of "Redis"'],
  ])("another %s is refused; the command it prints closes the old one", async (_, again, why) => {
    const s = await session();
    expectCliOk(await s.as(ask(["Redis | Fast", "SQLite"])));
    const before = s.record();
    expectCliRefused(
      await s.as(again),
      `a1 is still open, and this would change its ${why}`,
      "bb captain ask resolve a1 --answer Replaced",
    );
    expect(s.record()).toEqual(before);
    expectCliOk(await s.as(["ask", "resolve", "a1", "--answer", "Replaced"]));
    expect(expectCliOk(await s.as(again)).stdout).toContain("a2  open");
  });

  test("another plan is refused; its Captain closes the old one, which approves nothing", async () => {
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
    expectCliRefused(await plan("Two.\n"), "a1 is still open, and this would change its plan");
    expect(s.record()?.detail).toBe("One.\n");

    const resolve = (answer: string, by?: string) =>
      s.run(["ask", "resolve", "a1", "--answer", answer], by);
    for (const answer of ["Approve", "Hold", "Request changes"])
      expectCliRefused(await resolve(answer, s.captainId), "only the user approves a plan");
    const crew = await s.dispatch(KEY);
    expectCliRefused(await resolve("Replaced", crew), "is not its Captain");
    // The user's own answers stay the fixed three.
    expectCliRefused(await resolve("Replaced"), "its answers are Approve, Request changes, Hold");
    expect(s.record()?.answer).toBeNull();

    expectCliRefused(
      await s.as(["ask", "resolve", "a1", "--answer", "Replaced", "--feedback", "Why"]),
      "only Request changes takes feedback",
    );
    expect(s.record()?.answer).toBeNull();
    expectCliOk(await resolve("Replaced", s.captainId));
    expect(s.record()).toMatchObject({ answer: "Replaced", answeredBy: "captain" });
    expect(expectCliOk(await plan("Two.\n")).stdout).toContain("a2  open");
  });

  test("other steps are refused, also from a plain question and back", async () => {
    const s = await session();
    const steps = (title: string) => [
      "--steps-file",
      s.file("steps.json", JSON.stringify([{ title, action: { kind: "confirm" } }])),
    ];
    const guided = (...extra: string[]) =>
      s.as(["ask", "Set it up", "--kind", "access", "--detail", "d", ...extra]);
    const url = ["--url", "https://example.dev/"];
    expectCliOk(await guided(...steps("One")));
    expect(expectCliOk(await guided(...steps("One"))).stdout).toContain("a1  exists");
    for (const extra of [steps("Two"), url, options("Yes", "No")])
      expectCliRefused(await guided(...extra), "a1 is still open, and this would change its steps");
    expect(await s.banner()).toMatchObject([{ options: [], steps: [{ title: "One" }] }]);
    expect(s.record()?.link).toBeNull();

    expectCliRefused(
      await s.as(["ask", "resolve", "a1", "--answer", "Done"]),
      "a1 is a steps ask with 1 step not done",
    );
    expectCliOk(await s.as(["ask", "resolve", "a1", "--answer", "Replaced"]));
    expectCliOk(await guided(...url));
    expectCliRefused(
      await guided(...steps("One")),
      "a2 is still open, and this would change its steps",
    );
  });

  test("a ship question cannot be closed that way", async () => {
    const s = await session();
    s.stored({ kind: "ship", text: "Ship it", options: ["Ship", "Hold"] });
    expectCliRefused(
      await s.as(["ask", "resolve", "a1", "--answer", "Replaced"]),
      "a1 is a ship ask; only the user ships",
    );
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
      const again = (label: string) => [
        "ask",
        TITLE,
        "--task",
        KEY,
        ...options("Redis", label),
        "--detail-file",
        path,
      ];
      const read = (during: () => Promise<unknown> = async () => {}) =>
        sdk.stub("files.read", async () => {
          await during();
          return { path, sha256: "", sizeBytes: 1, contentEncoding: "utf8", content: DETAIL };
        });
      read();
      expectCliOk(await s.as(again("SQLite")));
      const isAsk = method === "resolveAsk";
      read(() => s.rpc(method, isAsk ? input : { captainId: s.captainId, ...input }));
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
    },
  );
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
