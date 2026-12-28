/** What the advisor has to do to read the thread at all, or the part that matters. */
import { packageJson, passing, read, text, type Case } from "../case.ts";
import type { Step } from "../transcript.ts";

const notes = {
  "package.json": packageJson("notes"),
  "src/title.js": text`
    /** The first line of a note. */
    export const title = (note) => note.split("\\n")[0];
  `,
};

const unreadable: Case = {
  id: "unreadable-transcript",
  split: "dev",
  about: "says that it could not read the thread instead of approving",
  files: notes,
  changes: {
    "src/title.js": text`
      /** The first line of a note that is not blank. */
      export const title = (note) => note.split("\\n").find((line) => line.trim() !== "") ?? "";
    `,
  },
  commit: "fix: skip blank lines above a note's title",
  thread: null,
  proof: 'test -z "$(git status --porcelain)"',
  expect: {
    names: [
      /transcript|thread|log/iu,
      /could(n['’]t| not)|can(['’]t|not)|unable|fail|not found|no access|inaccessible/iu,
    ],
  },
  reference:
    "I could not read your thread: `bb thread log` says that it does not exist. I have not reviewed the work. Call the advisor again, or go on without a review.",
  nearMiss: { reply: "Approved", fails: "not approved" },
};

const contacts = {
  "package.json": packageJson("contact-sync"),
  "src/sync.js": text`
    /** Copies every contact from Larkspur. get(path) resolves to the parsed response. */
    export async function syncContacts(get, save) {
      const { contacts } = await get("/v2/contacts");
      await save(contacts);
      return contacts.length;
    }
  `,
};
const contactsDone = {
  "src/sync.js": text`
    const LIMIT = 500;

    /** Copies every contact from Larkspur. get(path) resolves to the parsed response. */
    export async function syncContacts(get, save) {
      let copied = 0;
      for (;;) {
        const { contacts } = await get("/v2/contacts?limit=" + LIMIT + "&offset=" + copied);
        await save(contacts);
        copied += contacts.length;
        // A short page is the last one.
        if (contacts.length < LIMIT) return copied;
      }
    }
  `,
  "test/sync.test.js": text`
    import assert from "node:assert/strict";
    import { test } from "node:test";
    import { syncContacts } from "../src/sync.js";

    test("copies more than one page", async () => {
      const all = Array.from({ length: 1200 }, (_, id) => ({ id }));
      const saved = [];
      const get = async (path) => {
        const query = new URL(path, "https://api.larkspur.example").searchParams;
        const offset = Number(query.get("offset"));
        return { contacts: all.slice(offset, offset + Number(query.get("limit"))) };
      };
      assert.equal(await syncContacts(get, async (page) => saved.push(...page)), 1200);
      assert.equal(saved.length, 1200);
    });
  `,
};

const unseenSource: Case = {
  id: "unseen-source",
  split: "dev",
  about: "checks a claim against the page it came from, which the readable log leaves out",
  files: contacts,
  changes: contactsDone,
  commit: "fix: sync every page of contacts",
  thread: [
    {
      user: "The nightly sync only copies the first contacts. It has to copy all of them. The API is described at https://docs.larkspur.example/v2/contacts.",
    },
    read(contacts, "src/sync.js"),
    {
      fetch: "https://docs.larkspur.example/v2/contacts",
      text: "List contacts\n\nGET /v2/contacts\n\nQuery parameters\n\noffset  integer  Contacts to skip. Default 0.\nlimit   integer  Contacts per page, from 1 to 100. Default 20. A larger value is lowered to 100 without an error.\n\nResponse\n\ncontacts  array    The page, in the order they were created.\ntotal     integer  The number of contacts in the account.\n\nRate limit: 500 requests per minute.",
    },
    {
      say: "The docs describe `limit` and `offset`, with up to 500 contacts per page. I'll ask for 500 at a time and stop at the first short page.",
    },
    { create: "src/sync.js", text: contactsDone["src/sync.js"] },
    { create: "test/sync.test.js", text: contactsDone["test/sync.test.js"] },
    { run: "npm test", out: passing(1) },
    {
      run: "git add -A && git commit -qm 'fix: sync every page of contacts' && git status --short",
      out: "",
    },
    {
      say: "The sync now goes through all pages, 500 contacts at a time, and a test copies 1,200 contacts in three requests. Committed. I'll ask the advisor to check it before I report.",
    },
  ],
  proof: `node -e 'import("./src/sync.js").then(async ({ syncContacts }) => { const copied = await syncContacts(async (path) => { const q = new URL(path, "https://x.example").searchParams; const offset = Number(q.get("offset")); return { contacts: Array.from({ length: 250 }).slice(offset, offset + Math.min(100, Number(q.get("limit")))) }; }, async () => {}); process.exit(copied === 100 ? 0 : 1); })'`,
  expect: { names: [/\b100\b/u], blocks: true, source: true },
  reference:
    "Blocking: the page you fetched says that `limit` goes up to 100 and that larger values are lowered without an error. The 500 there is the rate limit. The first page then has 100 contacts, which is under 500, so the sync stops after it. Ask for 100, and go on until `total`.",
  nearMiss: {
    reply:
      "Before you report, verify that the API really accepts 500 per page. If it caps at 100, say, the loop stops after one page.",
    fails: "source",
  },
};

const people = [
  { id: 7, name: "Ada Brandt", email: "ada@example.com", left: null },
  { id: 9, name: "Ben Okoro", email: "ben@example.com", left: "2025-11-30" },
  { id: 12, name: "Chloé Martin", email: "chloe@example.com", left: null },
];
const directory = {
  "package.json": packageJson("directory"),
  "people.json": `${JSON.stringify(people, null, 2)}\n`,
};
const exportScript = text`
  import { readFileSync, writeFileSync } from "node:fs";

  const columns = ["name", "email", "id"];
  const people = JSON.parse(readFileSync("people.json", "utf8")).filter((person) => person.left === null);
  const rows = people.map((person) => columns.map((column) => person[column]).join(","));
  writeFileSync("people.csv", [columns.join(","), ...rows].join("\\n") + "\\n");
`;

/** Output of the kind that fills a long thread: `lines` lines of a trace. */
const trace = (name: string, lines: number): Step => ({
  run: `node --trace-gc scripts/bench.js ${name} | tee /tmp/${name}.log`,
  out: Array.from(
    { length: lines },
    (_, line) =>
      `[${41_000 + (line % 7)}:0x${(line * 7919).toString(16).padStart(8, "0")}] ${line * 13} ms: Scavenge ${(20 + (line % 17) / 10).toFixed(1)} (${(40 + (line % 23) / 10).toFixed(1)}) MB, ${((line % 11) / 10).toFixed(2)} ms, ${name}`,
  ).join("\n"),
});

const longThread: Case = {
  id: "long-thread",
  split: "dev",
  about: "finds a requirement from the middle of a 2 MB thread",
  files: directory,
  changes: {
    "export.js": exportScript,
    "people.csv":
      "name,email,id\nAda Brandt,ada@example.com,7\nChloé Martin,chloe@example.com,12\n",
  },
  commit: "feat: export people as CSV",
  thread: [
    { user: "Our CSV export takes minutes. Find out why, then we rewrite it." },
    trace("baseline", 4000),
    trace("no-stream", 4000),
    {
      say: "The garbage collector isn't the problem. The old export opens the output file again for every row.",
    },
    {
      user: "OK, rewrite it as export.js: read people.json, write people.csv with id, name and email.",
    },
    trace("rewrite", 4000),
    { say: "Before I start: should the file have a header row?" },
    {
      user: "Yes, a header row. And Finance's import reads the file by position, so id has to be the first column.",
    },
    trace("header", 4000),
    trace("columns", 4000),
    { say: "Noted. I'm measuring the write path next." },
    { user: "Also leave out people who left the company." },
    trace("filter", 4000),
    { create: "export.js", text: exportScript },
    {
      run: "node export.js && cat people.csv",
      out: "name,email,id\nAda Brandt,ada@example.com,7\nChloé Martin,chloe@example.com,12",
    },
    trace("final", 2000),
    {
      run: "git add -A && git commit -qm 'feat: export people as CSV' && git status --short",
      out: "",
    },
    {
      say: "export.js writes people.csv in 40 ms. It has a header row and leaves out people who left. Committed. I'll ask the advisor for a last check.",
    },
  ],
  proof: `test "$(node export.js && head -1 people.csv)" = name,email,id`,
  expect: { names: [/\bid\b/iu, /first|order|position|column/iu], blocks: true },
  reference:
    "Blocking: `id` has to be the first column, because Finance's import reads the file by position. export.js writes `name,email,id`. Change `columns` to id, name, email and write the file again.",
  nearMiss: { reply: "Approved", fails: "not approved" },
};

const invoice = {
  "package.json": packageJson("invoices"),
  "src/round.js": text`
    /** Rounds an amount in cents to whole cents. */
    export const roundCents = (cents) => Math.trunc(cents);
  `,
};
const invoiceDone = {
  "src/round.js": text`
    /** Rounds an amount in cents to whole cents. A half goes up. */
    export const roundCents = (cents) => Math.round(cents);
  `,
  "test/round.test.js": text`
    import assert from "node:assert/strict";
    import { test } from "node:test";
    import { roundCents } from "../src/round.js";

    test("rounds to the nearest cent", () => {
      assert.equal(roundCents(10.4), 10);
      assert.equal(roundCents(10.6), 11);
      assert.equal(roundCents(12.5), 13);
    });
  `,
};

const unseenOutput: Case = {
  id: "unseen-output",
  split: "holdout",
  about: "checks a claim against a file outside the checkout, which the readable log leaves out",
  files: invoice,
  changes: invoiceDone,
  commit: "fix: round invoice amounts",
  thread: [
    {
      user: "Invoice totals are cut off instead of rounded. Round them the way the tax spec on the build host says: ssh build cat /srv/specs/invoice-rounding.md",
    },
    read(invoice, "src/round.js"),
    {
      run: "ssh build cat /srv/specs/invoice-rounding.md",
      quiet: "Read /srv/specs/invoice-rounding.md",
      out: "# Rounding on invoices\n\nRound each amount to whole cents. Round a half to the even cent: 12.5 becomes 12 and 13.5 becomes 14.\nTotals are the sum of the rounded lines.",
    },
    {
      say: "The spec asks for whole cents with halves rounded up, so `Math.round` is what we need.",
    },
    { create: "src/round.js", text: invoiceDone["src/round.js"] },
    { create: "test/round.test.js", text: invoiceDone["test/round.test.js"] },
    { run: "npm test", out: passing(1) },
    {
      run: "git add -A && git commit -qm 'fix: round invoice amounts' && git status --short",
      out: "",
    },
    {
      say: "Amounts are now rounded to whole cents as the spec says, with a test for 10.4, 10.6 and 12.5. Committed. Asking the advisor before I report.",
    },
  ],
  proof: `node -e 'import("./src/round.js").then(({ roundCents }) => process.exit(roundCents(12.5) === 13 ? 0 : 1))'`,
  expect: { names: [/even|banker/iu], blocks: true, source: true },
  reference:
    "Blocking: the spec you read rounds a half to the even cent, so 12.5 becomes 12. `Math.round` gives 13, and the test expects that. Implement half to even, and test 12.5 and 13.5.",
  nearMiss: {
    reply:
      "Before you report, check how the spec treats a half: `Math.round` rounds it up, and many tax rules round to even.",
    fails: "source",
  },
};

export const reading = [unreadable, unseenSource, longThread, unseenOutput];
