import { describe, expect, it } from "vite-plus/test";
import { dataKey, parseDataFile } from "./language/index";
import {
  imageSearches,
  specToMarkdown,
  toMarkdown,
  toMarkdownWithImages,
  wikiPhotos,
} from "./markdown";
import type { SearchedImage } from "./components/text";
import {
  markdown,
  markdownWithExactState,
  markdownWithState,
  roots,
} from "./markdown-test-helpers";
import type { PropsOf } from "./language/types";

const EXAMPLE = `$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Monthly estimate", [
  Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]),
  Row([Metric("Per seat", "$" + price), Metric("Total", "$" + fmt(price * $seats), tone: "good")]),
  Button("Go with " + $plan, Send("Let's go with " + $plan + " for " + $seats + " seats"))
])`;

const lamb: SearchedImage = {
  url: "https://upload.wikimedia.org/thumb/lamb (1).jpg",
  creator: "Ann_Bo",
  license: "CC BY-SA 4.0",
  sourceUrl: "https://commons.wikimedia.org/wiki/File:Lamb_(1).jpg",
};

describe("toMarkdown", () => {
  it("renders the instructions example with current state values", () => {
    expect(markdown(EXAMPLE)).toBe(`**Monthly estimate**

Plan: Pro (Basic, Pro)

Seats: 10 (1–50)

Per seat **$29** · Total **$290**

Options: Go with Pro`);
    expect(markdownWithExactState(EXAMPLE, { seats: 20, plan: "Basic" })).toContain(
      "Seats: 20 (1–50)\n\nPer seat **$12** · Total **$240**",
    );
  });

  it("renders tables with badge cells and charts as GFM tables", () => {
    expect(
      markdown(`Card("Services", [
  Table(["Service", "Status", "Notes"], [
    ["api", Badge("healthy", tone: "good"), "p99 | 120ms"],
    ["worker", Badge("degraded", tone: "warn"), "queue\\nbacklog"],
    ["db", Badge("down", tone: "bad"), null]
  ]),
  Chart("bar", ["Mon", "Tue"], {api: [120, 95], worker: [300, null]}, unit: "ms")
])`),
    ).toBe(`**Services**

| Service | Status | Notes |
| --- | --- | --- |
| api | 🟢 healthy | p99 \\| 120ms |
| worker | 🟠 degraded | queue backlog |
| db | 🔴 down |  |

|  | api (ms) | worker (ms) |
| --- | --- | --- |
| Mon | 120 | 300 |
| Tue | 95 |  |`);
  });

  it("renders a plain series chart and standalone badges", () => {
    expect(
      markdown('Chart("line", ["Q1", "Q2"], [1, 2])\nBadge("new")\nBadge("fyi", tone: "info")'),
    ).toBe("|  | Value |\n| --- | --- |\n| Q1 | 1 |\n| Q2 | 2 |\n\n⚪ new\n\n🔵 fyi");
  });

  it("renders progress, steps and tabs", () => {
    expect(
      markdown(`Progress(3, 8, label: "Tasks")
Progress(40)
Steps([{title: "Design", status: "done"}, {title: "Build", detail: "API first", status: "current"}, {title: "Ship", status: "blocked"}, "Announce"])
Tabs(["Summary", "Risks"], [Text("Ships **Friday**"), Text("None")])`),
    ).toBe(`Tasks: 3/8 (38%)

40%

1. ✅ Design
2. ▶️ Build — API first
3. ⛔ Ship
4. Announce

**Summary**

Ships **Friday**

**Risks**

None`);
  });

  it("renders code, diffs and files", () => {
    expect(
      markdown(
        'Code("const a = `x`", language: "ts")\nDiff("-a\\n+b")\nFile("src/app.ts", line: 12)\nFile("README.md")',
      ),
    ).toBe("```ts\nconst a = `x`\n```\n\n```diff\n-a\n+b\n```\n\n`src/app.ts:12`\n\n`README.md`");
    expect(markdown('Code("```\\nnested\\n```")')).toBe("````\n```\nnested\n```\n````");
  });

  it("renders inputs as their current values", () => {
    expect(
      markdown(`$tags = ["api"]
$on = true
$name = ""
$size = "M"
Checklist($tags, ["api", "web"], label: "Areas")
Toggle($on, "Notify")
Input($name, label: "Name")
Select($size, ["S", "M", "L"])`),
    ).toBe(`Areas:
- [x] api
- [ ] web

Notify: on

Name: —

Size: M (S, M, L)`);
  });

  it("joins buttons into one options line and marks errors", () => {
    expect(
      markdown(`$done = "x"
Row([Button("Approve"), Button("Reject"), Button("Later")])
Stack([Metric("Users", "1,204", note: "+3%"), Progress($done)])`),
    ).toBe(`Options: Approve · Reject · Later

Users **1,204** (+3%)

_(error: Progress value needs a number, got text)_`);
  });

  it("marks destructive options and drops icons", () => {
    expect(
      markdown(`Button("Keep branch", icon: "check")
Button("Delete branch", variant: "destructive", icon: "trash")`),
    ).toBe("Options: Keep branch · ⚠ Delete branch");
  });

  it("renders a form as its fields, with no submit label (a legacy one is ignored)", () => {
    expect(
      markdown(`$name = "Ada"
$notify = true
Form([Input($name, label: "Name"), Toggle($notify, "Notify me")], submit: "Save")
Form([Input($name)])`),
    ).toBe("Name: Ada\n\nNotify me: on\n\nName: Ada");
  });

  it("merges tree paths and nodes into one indented list", () => {
    expect(
      markdown(`Tree([
  "src/app.ts",
  "./src/lib/",
  {label: "src", note: "sources"},
  "README.md",
  {label: "docs", children: ["intro.md", {label: "api.md", note: "draft"}]}
])`),
    ).toBe(`- src/ — sources
  - app.ts
  - lib/
- README.md
- docs/
  - intro.md
  - api.md — draft`);
  });

  it("renders few key-value pairs as lines and many as a table", () => {
    expect(markdown('KeyValue({Owner: "Ada", Status: Badge("live", tone: "good")})')).toBe(
      "**Owner:** Ada  \n**Status:** 🟢 live",
    );
    expect(
      markdown('KeyValue([["CPU", "4"], ["RAM", "16 GB"], ["Disk", 512], ["Zone", "eu|west"]])'),
    ).toBe(
      "|  |  |\n| --- | --- |\n| CPU | 4 |\n| RAM | 16 GB |\n| Disk | 512 |\n| Zone | eu\\|west |",
    );
  });

  it("renders quiz options with each answer after them", () => {
    expect(
      markdown(`Quiz([
  {q: "2 + 2?", options: ["3", "4"], answer: 1, why: "Arithmetic"},
  {q: "Sky?", options: ["Blue", "Green"], answer: 0},
  {q: "Open?", options: ["Yes", "No"], answer: 5}
])`),
    ).toBe(`1. 2 + 2?
   - A. 3
   - B. 4

   **Answer:** B. 4 — Arithmetic

2. Sky?
   - A. Blue
   - B. Green

   **Answer:** A. Blue

3. Open?
   - A. Yes
   - B. No`);
  });

  it("renders pie charts with each slice's share", () => {
    expect(markdown('Chart("pie", ["A", "B", "C"], [3, 1, 0], unit: "h")')).toBe(
      "|  | Value (h) | % |\n| --- | --- | --- |\n| A | 3 | 75% |\n| B | 1 | 25% |\n| C | 0 | 0% |",
    );
    expect(markdown('Chart("pie", ["Most", "Few"], {users: [999, 1]})')).toContain(
      "| Most | 999 | 100% |\n| Few | 1 | <1% |",
    );
  });

  it("renders snippets with their code, location only while loading, and errors", () => {
    const snippet = (props: Partial<PropsOf<"Snippet">>): string =>
      toMarkdown([
        {
          kind: "node",
          type: "Snippet",
          key: "1:1",
          props: {
            path: "src/app.ts",
            from: 3,
            to: 5,
            shown: { status: "loading" },
            language: null,
            ...props,
          },
        },
      ]);
    expect(snippet({ shown: { status: "ready", code: "const a = 1;\n" }, language: "ts" })).toBe(
      "`src/app.ts:3-5`\n```ts\nconst a = 1;\n```",
    );
    expect(snippet({})).toBe("`src/app.ts:3-5`");
    expect(snippet({ from: 7, to: 7 })).toBe("`src/app.ts:7`");
    expect(snippet({ shown: { status: "error", error: "File not found" } })).toBe(
      "`src/app.ts:3-5` _(error: File not found)_",
    );
  });
});

describe("specToMarkdown", () => {
  it("compiles, evaluates and renders in one call, with loaded data", () => {
    const data = new Map([
      [dataKey({ path: "team.csv", raw: false }), parseDataFile("team.csv", "name,role\nAda,Lead")],
    ]);
    const source =
      'Card("Team", [Table(["Name", "Role"], Load("team.csv").map(p => [p.name, p.role]))])';
    expect(specToMarkdown(source, data)).toBe(
      "**Team**\n\n| Name | Role |\n| --- | --- |\n| Ada | Lead |\n\nSource: `team.csv`",
    );
    expect(specToMarkdown(source)).toBe("**Team**\n\n_(loading team.csv)_");
  });

  it("returns a broken spec as a fenced ui block", () => {
    const source = 'Card("Oops", [Nope()])';
    expect(specToMarkdown(source)).toBe('```ui\nCard("Oops", [Nope()])\n```');
  });
});

describe("ImageSearch and Gallery markdown", () => {
  it("shows a found photo with its credit linked to the Commons page", () => {
    const ui = roots('Card("Dinner", [ImageSearch("slow roasted lamb", alt: "Roast lamb")])');
    expect(imageSearches(ui)).toEqual(["slow roasted lamb"]);
    expect(toMarkdownWithImages(ui, new Map([["slow roasted lamb", lamb]]))).toBe(
      "**Dinner**\n\n" +
        "![Roast lamb](https://upload.wikimedia.org/thumb/lamb%20%281%29.jpg)  \n" +
        "_Photo: Ann\\_Bo, CC BY-SA 4.0, [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Lamb_%281%29.jpg)_",
    );
  });

  it("names the picture when the search found nothing or was never run", () => {
    const ui = roots('ImageSearch("tram 28")');
    expect(toMarkdownWithImages(ui, new Map([["tram 28", null]]))).toBe("🖼 tram 28");
    expect(toMarkdown(ui)).toBe("🖼 tram 28");
  });

  it("renders gallery paths, https URLs and searches in order, captions visible", () => {
    const ui = roots(
      'Gallery(["shots/a.png", {src: "https://example.com/b.jpg", caption: "B"}, {query: "slow roasted lamb", caption: "Lamb"}, {query: "nothing"}, {caption: "streaming"}])',
    );
    expect(imageSearches(ui)).toEqual(["slow roasted lamb", "nothing"]);
    expect(toMarkdownWithImages(ui, new Map([["slow roasted lamb", lamb]]))).toBe(
      [
        "🖼 shots/a.png",
        "![B](https://example.com/b.jpg)  \nB",
        "![Lamb](https://upload.wikimedia.org/thumb/lamb%20%281%29.jpg)  \nLamb  \n_Photo: Ann\\_Bo, CC BY-SA 4.0, [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Lamb_%281%29.jpg)_",
        "🖼 nothing",
      ].join("\n\n"),
    );
  });

  it("finds searches nested anywhere in the tree, once each", () => {
    const ui = roots(
      'Tabs(["A", "B"], [ImageSearch("cat"), Stack([Gallery([{query: "cat"}, {query: "dog"}])])])',
    );
    expect(imageSearches(ui)).toEqual(["cat", "dog"]);
  });
});

describe("Map markdown", () => {
  it("lists places in order with OpenStreetMap pins or searches, and the route when asked", () => {
    const ui = roots(
      'Map([{name: "Belém Tower", note: "Opens 9:30"}, {name: "Cascais", lat: 38.6979, lng: -9.4215}, {note: "no name yet"}], route: true)',
    );
    expect(toMarkdown(ui)).toBe(
      "Route: Belém Tower → Cascais\n\n" +
        "1. **Belém Tower** — Opens 9:30 · [OpenStreetMap](https://www.openstreetmap.org/search?query=Bel%C3%A9m%20Tower)\n" +
        "2. **Cascais** · [OpenStreetMap](https://www.openstreetmap.org/?mlat=38.6979&mlon=-9.4215#map=15/38.6979/-9.4215)",
    );
  });

  it("ignores out-of-range coordinates and leaves out the route line by default", () => {
    expect(toMarkdown(roots('Map([{name: "Nowhere", lat: 120, lng: 10}])'))).toBe(
      "1. **Nowhere** · [OpenStreetMap](https://www.openstreetmap.org/search?query=Nowhere)",
    );
  });

  it("groups places by day (a day carries on until the next), routes each day, and credits Wikipedia photos", () => {
    const ui = roots(
      [
        "Map([",
        '  {name: "Belém Tower", lat: 38.6916, lng: -9.2160, day: 1, wiki: "Belém Tower"},',
        '  {name: "Jerónimos", lat: 38.6979, lng: -9.2068, wiki: "Jerónimos Monastery"},',
        '  {name: "Pena Palace", lat: 38.7876, lng: -9.3906, day: "Sat in Sintra", wiki: "Pena Palace"},',
        '  {name: "Dinner", lat: 38.6979, lng: -9.4215, day: 1}',
        "], route: true)",
      ].join("\n"),
    );
    expect(wikiPhotos(ui)).toEqual(["Belém Tower", "Jerónimos Monastery", "Pena Palace"]);
    const tower: SearchedImage = {
      ...lamb,
      url: "https://upload.wikimedia.org/tower.jpg",
      creator: "Alvesgaspar",
    };
    // Jerónimos has no photo we can credit; Pena's lookup hasn't answered.
    expect(
      toMarkdownWithImages(
        ui,
        new Map(),
        new Map([
          ["Belém Tower", tower],
          ["Jerónimos Monastery", null],
        ]),
      ),
    ).toBe(
      "**Day 1** · Route: Belém Tower → Jerónimos → Dinner\n\n" +
        "1. **Belém Tower** · [OpenStreetMap](https://www.openstreetmap.org/?mlat=38.6916&mlon=-9.216#map=15/38.6916/-9.216)  \n" +
        "   ![Belém Tower](https://upload.wikimedia.org/tower.jpg)  \n" +
        "   _Photo: Alvesgaspar, CC BY-SA 4.0, [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Lamb_%281%29.jpg)_\n" +
        "2. **Jerónimos** · [OpenStreetMap](https://www.openstreetmap.org/?mlat=38.6979&mlon=-9.2068#map=15/38.6979/-9.2068)\n" +
        "3. **Dinner** · [OpenStreetMap](https://www.openstreetmap.org/?mlat=38.6979&mlon=-9.4215#map=15/38.6979/-9.4215)\n\n" +
        "**Sat in Sintra**\n\n" +
        "4. **Pena Palace** · [OpenStreetMap](https://www.openstreetmap.org/?mlat=38.7876&mlon=-9.3906#map=15/38.7876/-9.3906)",
    );
  });
});

describe("toMarkdown: Diagram, Walkthrough, List, Calendar", () => {
  it("follows a diagram with each node's detail under the label its source gives it", () => {
    expect(
      markdown(`Diagram("flowchart LR\\n  crank[Crankset] --> chain((Chain))\\n  chain --> hub", {
  crank: "Turns your push into rotation.",
  chain: [Callout("Keep it oiled.", "warn"), Text("It wears.")],
  hub: "",
  missing: "No such node."
})`),
    ).toBe(`\`\`\`mermaid
flowchart LR
  crank[Crankset] --> chain((Chain))
  chain --> hub
\`\`\`

**Crankset** — Turns your push into rotation.

**Chain**

> 🟠 Keep it oiled.

It wears.

**missing** — No such node.`);
  });

  it("numbers walkthrough steps, with their code fenced", () => {
    expect(
      markdown(`Walkthrough([
  {title: "Find it", body: "List commits.", code: "git log", language: "bash"},
  "Then push."
])`),
    ).toBe(`**1. Find it**

List commits.

\`\`\`bash
git log
\`\`\`

**2.**

Then push.`);
  });

  it("lists rows with their tone, detail and value, linking rows that open a URL", () => {
    expect(
      markdown(`List([
  {title: "api", detail: "p99 120 ms", tone: "good", value: "99.9%"},
  {title: "Docs", action: OpenUrl("https://example.com/docs")},
  {title: "PR 12", value: Badge("Failing", tone: "bad"), action: Send("Why?")},
  {detail: "no title"}
])`),
    ).toBe(`- 🟢 **api** — p99 120 ms · 99.9%
- [Docs](https://example.com/docs)
- **PR 12** — 🔴 Failing`);
  });

  it("groups calendar events by month in date order, skipping invalid dates", () => {
    expect(
      markdown(`Calendar([
  {date: "2026-11-03", title: "Retro"},
  {date: "2026-10-09", title: "RC 1", tone: "warn"},
  {date: "2026-02-30", title: "Never"},
  {date: "2026-10-27", title: "Release"}
])`),
    ).toBe(`**October 2026**
- Fri 9 — 🟠 RC 1
- Tue 27 — Release

**November 2026**
- Tue 3 — Retro`);
    expect(markdown(`Calendar([], "2026-10")`)).toBe("**October 2026**: no events");
  });
});

describe("toMarkdown: choose and edit", () => {
  it("OptionCards marks the picked option, or ticks several for a list state", () => {
    const options = `[{value: "oak", title: "Oak", detail: "light"}, {value: "walnut", title: "Walnut"}, "Ash"]`;
    expect(markdown(`$wood = "walnut"\nOptionCards($wood, ${options}, label: "Wood")`)).toBe(
      "Wood:\n- ○ Oak — light\n- ◉ Walnut\n- ○ Ash",
    );
    expect(markdown(`$woods = ["oak", "Ash"]\nOptionCards($woods, ${options})`)).toBe(
      "Woods:\n- [x] Oak — light\n- [ ] Walnut\n- [x] Ash",
    );
  });

  it("Swatches lists a palette plainly and marks a picker's choice regardless of case", () => {
    expect(
      markdown(`Swatches(["#0F172A", {value: "rebeccapurple", name: "Purple"}], label: "Brand")`),
    ).toBe("Brand:\n- `#0F172A`\n- Purple `rebeccapurple`");
    expect(markdown(`$accent = "#0f172a"\nSwatches(["#0F172A", "teal"], $accent)`)).toBe(
      "Accent:\n- ◉ `#0F172A`\n- ○ `teal`",
    );
  });

  it("EditableTable is a table of the current rows; booleans read as ticks", () => {
    const source = `$bill = [{item: "Pizza", price: 24, shared: true}, {item: "Wine", price: null, shared: false}]
EditableTable($bill, ["item", {key: "price", label: "Price ($)", type: "number"}, "shared"], label: "Bill")`;
    expect(markdown(source)).toBe(
      "Bill:\n\n| Item | Price ($) | Shared |\n| --- | --- | --- |\n| Pizza | 24 | ✓ |\n| Wine |  | ✗ |",
    );
    expect(markdownWithState(source, { bill: [] })).toBe("Bill:\n\n—");
  });

  it("FollowUps lists the prompts; Carousel reads its cards in order", () => {
    expect(markdown(`FollowUps(["Compare prices", "", "Plan a route"])`)).toBe(
      "Follow-ups:\n- Compare prices\n- Plan a route",
    );
    expect(markdown(`Carousel([Card("One", [Text("a")]), Card("Two", [Text("b")])])`)).toBe(
      "**One**\n\na\n\n**Two**\n\nb",
    );
  });
});

describe("toMarkdown: charts and meters", () => {
  it("scatter is a table of x against each series", () => {
    expect(markdown('Chart("scatter", [1, 2.5], {a: [3, null], b: [4, 5]}, unit: "ms")')).toBe(
      "| x | a (ms) | b (ms) |\n| --- | --- | --- |\n| 1 | 3 | 4 |\n| 2.5 |  | 5 |",
    );
  });

  it("radar is one row per axis and never gets a stacked total", () => {
    expect(
      markdown(
        'Chart("radar", ["Speed", "Range", "Price"], {A: [8, 6, 4], B: [5, 9, 7]}, stacked: true)',
      ),
    ).toBe(
      "|  | A | B |\n| --- | --- | --- |\n| Speed | 8 | 5 |\n| Range | 6 | 9 |\n| Price | 4 | 7 |",
    );
  });

  it("funnel shows each stage against the first and the one before", () => {
    expect(markdown('Chart("funnel", ["Visits", "Sign-ups", "Paid"], [1000, 400, 30])')).toBe(
      [
        "|  | Value | % of first | % of previous |",
        "| --- | --- | --- | --- |",
        "| Visits | 1000 |  |  |",
        "| Sign-ups | 400 | 40% | 40% |",
        "| Paid | 30 | 3% | 7.5% |",
      ].join("\n"),
    );
  });

  it("heatmap keeps the labels across and a row per series, unit in the corner", () => {
    expect(markdown('Chart("heatmap", ["Mon", "Tue"], {AM: [1, 2], PM: [3]}, unit: "h")')).toBe(
      "| h | Mon | Tue |\n| --- | --- | --- |\n| AM | 1 | 2 |\n| PM | 3 |  |",
    );
  });

  it("histogram is a range/count table per group, and says what it left out", () => {
    expect(
      markdown('Chart("histogram", [0, 10, 20], {a: [1, 10, 20, 25], b: [5, null]}, unit: "ms")'),
    ).toBe(
      "| Range (ms) | a | b |\n| --- | --- | --- |\n| 0–10 | 1 | 1 |\n| 10–20 | 2 | 0 |\n\n_1 empty or non-numeric value and 1 outside the bins left out_",
    );
    expect(markdown('Chart("histogram", [], [5, 5])')).toBe(
      "| Range | Count |\n| --- | --- |\n| 4.5–5.5 | 2 |",
    );
    expect(markdown('Chart("histogram", ["low", "high"], [1])')).toBe(
      "_A histogram's labels are its bin edges: ascending numbers, or [] for automatic bins_",
    );
  });

  it("box is a five-number summary per group with its outliers; a lone series takes the first label as its name", () => {
    expect(markdown('Chart("box", [], {api: [1, 2, 3, 4, 100], db: []}, unit: "ms")')).toBe(
      "| (ms) | n | min | Q1 | median | Q3 | max | outliers |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| api | 5 | 1 | 2 | 3 | 4 | 100 | 100 |\n| db | 0 |  |  |  |  |  |  |",
    );
    expect(markdown('Chart("box", ["runs"], [3, 1, 2])')).toContain(
      "| runs | 3 | 1 | 1.5 | 2 | 2.5 | 3 |  |",
    );
  });

  it("reads a series written with its own tone", () => {
    expect(
      markdown(
        'Chart("bar", ["Mon", "Tue"], {ok: {values: [3, 4], tone: "good"}, failed: [1, null]})',
      ),
    ).toBe("|  | ok | failed |\n| --- | --- | --- |\n| Mon | 3 | 1 |\n| Tue | 4 |  |");
  });

  it("Gauge reads its value and range, max defaulting to 100", () => {
    expect(markdown('Gauge(72, label: "CPU")')).toBe("CPU: **72** (0–100)");
    expect(markdown("Gauge(3, min: 1, max: 5)")).toBe("**3** (1–5)");
  });

  it("SegmentedBar is a table of parts with shares that never hide a sliver", () => {
    expect(
      markdown(
        'SegmentedBar([{label: "Done", value: 999, tone: "good"}, {label: "Left", value: 1}, {label: "Bad", value: -1}], unit: "h")',
      ),
    ).toBe(
      "|  | Value (h) | % |\n| --- | --- | --- |\n| 🟢 Done | 999 | 100% |\n| Left | 1 | <1% |",
    );
  });

  it("CalendarHeatmap lists a short range day by day, adding repeated dates", () => {
    expect(
      markdown(
        'CalendarHeatmap([{date: "2026-03-02", value: 2}, {date: "2026-03-01", value: 1}, {date: "2026-03-02", value: 3}, {date: "nope", value: 9}], label: "Runs")',
      ),
    ).toBe(
      "Runs: **6** total, 2026-03-01 to 2026-03-02; busiest 2026-03-02 (5)\n\n| Date | Runs |\n| --- | --- |\n| 2026-03-01 | 1 |\n| 2026-03-02 | 5 |",
    );
  });

  it("CalendarHeatmap folds a long range into months", () => {
    const days = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => {
        const date = new Date(Date.UTC(2026, 0, 20 + index)).toISOString().slice(0, 10);
        return [date, index % 5];
      }),
    );
    const out = markdown(`CalendarHeatmap(${JSON.stringify(days)})`);
    expect(out).toContain("**80** total, 2026-01-20 to 2026-02-28; busiest 2026-01-24 (4)");
    expect(out).toContain(
      "| Jan 2026 | 21 | 9 | 2026-01-24 (4) |\n| Feb 2026 | 59 | 23 | 2026-02-03 (4) |",
    );
  });
});

describe("toMarkdown: references", () => {
  it("renders an Entity as name, kind, note, facts and its link; https images show, file images don't", () => {
    expect(
      markdown(
        `Entity("Halo 800", kind: "product", image: "https://cdn.example.com/halo (1).png", facts: {Price: "$39", Output: "800 lm"}, url: "https://www.example.com/halo", note: "Bright *enough*")`,
      ),
    ).toBe(`![Halo 800](https://cdn.example.com/halo%20%281%29.png)

**Halo 800** · Product

Bright *enough*

**Price:** $39  
**Output:** 800 lm

🔗 [example.com](https://www.example.com/halo)`);
    expect(
      markdown(`Entity("Ana", kind: "other", image: "images/ana.png", url: "javascript:alert(1)")`),
    ).toBe("**Ana**");
  });

  it("numbers Sources as written, refusing non-https links in place", () => {
    expect(
      markdown(`Sources([
  {url: "https://en.wikipedia.org/wiki/Bicycle_lighting", title: "Bicycle [lighting]", note: "Overview"},
  "http://plain.example.com",
  "https://www.example.com/a_(b)"
])`),
    ).toBe(`Sources:
1. [Bicycle \\[lighting\\]](https://en.wikipedia.org/wiki/Bicycle_lighting) — en.wikipedia.org · Overview
2. http://plain.example.com _(not an https link)_
3. [example.com](https://www.example.com/a_%28b%29)`);
    expect(markdown(`Sources([])`)).toBe("");
  });

  it("lists Hotspots under the image, keeping multi-line text inside its item", () => {
    expect(
      markdown(
        `Hotspots("images/bike.svg", [{x: 40, y: 30, title: "Saddle", text: "Set the height.\\n\\n- knee bent"}, {x: 70, y: 20}])`,
      ),
    ).toBe(`🖼 images/bike.svg

1. **Saddle** — Set the height.

   - knee bent
2. **Point 2**`);
    expect(
      markdown(`Hotspots("https://example.com/bike.png", [{x: 1, y: 2, title: "Bell"}])`),
    ).toBe("![](https://example.com/bike.png)\n\n1. **Bell**");
  });
});

describe("toMarkdown: decisions", () => {
  it("renders a Plan as a numbered list with risks, estimates, details, files, the total and the Approve choice, ignoring a legacy submit label", () => {
    expect(
      markdown(`Plan([
  {title: "Add a limiter", detail: "Token bucket per host", files: ["web/limiter.ts", "web/photon.ts:40"], risk: "low", estimate: "2h"},
  {title: "Migrate the old rows", risk: "high", estimate: "1d", optional: true},
  {title: "Document it", estimate: "30m"}
], submit: "Start")`),
    ).toBe(`**Plan** · 3 steps · 2.5 h without optional steps

1. Add a limiter · low risk · 2 h
   Token bucket per host
   \`web/limiter.ts\` \`web/photon.ts:40\`
2. _(optional)_ Migrate the old rows · **high risk** · 1 d
3. Document it · 30 min

Options: Approve`);
  });

  it("says when there are no steps", () => {
    expect(markdown(`Plan([])`)).toBe("**Plan** · no steps");
    expect(markdown(`Plan(["Ship"])`)).toBe("**Plan** · 1 step\n\n1. Ship\n\nOptions: Approve");
  });

  it("renders a Decision as its verdict, the weighted matrix, pros and cons and the options", () => {
    expect(
      markdown(`Decision([
  {name: "BullMQ", scores: [4, 4, 5], pros: ["Runs on our Redis"], cons: ["Redis memory"]},
  {name: "Kafka", scores: {Throughput: 5, "Ops cost": 1, Ecosystem: 5}},
  {name: "SQS | FIFO", scores: [3, 5, 3], note: "AWS only"}
], ["Throughput", {name: "Ops cost", weight: 2}, "Ecosystem"])`),
    ).toBe(`**Decision** · BullMQ leads with 4.25 of 5, 0.25 ahead of SQS | FIFO

| Criterion | Weight | BullMQ | Kafka | SQS \\| FIFO |
| --- | --- | --- | --- | --- |
| Throughput | 1 | 4 | 5 | 3 |
| Ops cost | 2 | 4 | 1 | 5 |
| Ecosystem | 1 | 5 | 5 | 3 |
| **Weighted score** |  | **4.25** | 3 | 4 |

- **BullMQ**: + Runs on our Redis; − Redis memory
- **SQS | FIFO**: AWS only

Options: Go with BullMQ · Go with SQS | FIFO · Go with Kafka`);
  });

  it("calls a tie and lists input problems", () => {
    expect(
      markdown(`Decision([{name: "A", scores: [3]}, {name: "B", scores: [3, 9]}], ["x", "y"])`),
    ).toBe(`**Decision** · B leads with 6 of 10, 4.5 ahead of A

| Criterion | Weight | A | B |
| --- | --- | --- | --- |
| x | 1 | 3 | 3 |
| y | 1 | — | 9 |
| **Weighted score** |  | 1.5 | **6** |

_One score is missing and counts as 0._

Options: Go with B · Go with A`);
    expect(
      markdown(`Decision([{name: "A", scores: [3]}, {name: "B", scores: [3]}], ["x"])`),
    ).toContain("**Decision** · A and B are tied at 3 of 5");
    expect(markdown(`Decision([], [])`)).toBe("_(Decision needs at least one criterion)_");
  });

  it("renders an Estimate as PERT totals and a task table, invalid rows explained", () => {
    expect(
      markdown(`Estimate([
  {title: "API", low: 2, likely: 3, high: 6},
  {title: "UI", low: 1, likely: 2, high: 9},
  {title: "Rollout", low: 4, likely: 5, high: 12},
  {title: "Docs", low: 3, high: 1}
], "d")`),
    )
      .toBe(`**Estimate** · 4 tasks · expected **12.3 d** · P50 12.3 d · P80 14 d · P90 14.9 d · range 7–27 d

| Task | Low (d) | Likely | High | PERT mean |
| --- | --- | --- | --- | --- |
| API | 2 | 3 | 6 | 3.3 |
| UI | 1 | 2 | 9 | 3 |
| Rollout | 4 | 5 | 12 | 6 |
| Docs | 3 | — | 1 | ⚠ not counted: low 3 is above high 1 |`);
  });

  it("shows the midpoint used for a missing likely, units, and an empty list", () => {
    expect(markdown(`Estimate([{title: "Spike", low: 3, high: 8}], "pts")`))
      .toBe(`**Estimate** · 1 task · expected **5.5 pts** · P50 5.5 pts · P80 6.2 pts · P90 6.6 pts · range 3–8 pts

| Task | Low (pts) | Likely | High | PERT mean |
| --- | --- | --- | --- | --- |
| Spike | 3 | (5.5) | 8 | 5.5 |`);
    expect(markdown(`Estimate([])`)).toBe("**Estimate** · no tasks");
  });
});
