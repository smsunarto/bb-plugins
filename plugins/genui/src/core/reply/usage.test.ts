import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { replyBlocks, type StoredUi } from "./reply";
import { addUsage, asksUser, NO_USAGE, shownUsage } from "./usage";

const none = () => null;
const replyUsage = (text: string, find: (id: string) => StoredUi | null) =>
  shownUsage(
    replyBlocks(text).map((block) => ({
      block,
      ui: block.kind === "fence" ? block : find(block.id),
    })),
  );
const fence = (spec: string) => `\`\`\`ui\n${spec}\n\`\`\``;

describe("what a reply used", () => {
  it("counts every component call, nested ones too, and one block per component", () => {
    const spec = `$n = 1
rows = ["a", "b"].map(x => Text(x))
Card("Work", [Slider($n, 0, 9), $n > 3 ? Metric("Big", $n) : Metric("Small", \`\${$n}\`), Stack(rows), Button("Go", Send("go"))])`;
    expect(replyUsage(fence(spec), none)).toEqual({
      ui: 1,
      app: 0,
      tool: 0,
      broken: 0,
      components: {
        Card: { calls: 1, blocks: 1 },
        Slider: { calls: 1, blocks: 1 },
        Metric: { calls: 2, blocks: 1 },
        Stack: { calls: 1, blocks: 1 },
        Text: { calls: 1, blocks: 1 },
        Button: { calls: 1, blocks: 1 },
      },
    });
  });

  it("counts a ::ui line as the block it shows, and an app without looking inside", () => {
    const text = '::ui{id="aaaaaaaaaa"}\n\n::ui{id="bbbbbbbbbb"}\n\n::ui{id="gone000000"}';
    const usage = replyUsage(text, (id) =>
      id === "aaaaaaaaaa"
        ? { source: 'Card("A", [])', language: "ui" }
        : id === "bbbbbbbbbb"
          ? { source: "<p>Card()</p>", language: "app" }
          : null,
    );
    expect(usage).toEqual({
      ui: 1,
      app: 1,
      tool: 2,
      broken: 0,
      components: { Card: { calls: 1, blocks: 1 } },
    });
  });

  it("counts a broken block and the components it names", () => {
    const usage = replyUsage(fence('Card("Plan", [Choice("Plan", ["Basic"])])'), none);
    expect(usage.broken).toBe(1);
    expect(Object.keys(usage.components)).toEqual(["Card", "Choice"]);
  });

  it("counts a block past the limits as broken, without parsing it whole", () => {
    const deep = `Card("A", [Text(${"`${".repeat(3_900)}1${"}`".repeat(3_900)})])`;
    const long = `Card("${"x".repeat(200_000)}")`;
    for (const spec of [deep, long]) {
      expect(replyUsage(fence(spec), none)).toMatchObject({ ui: 1, broken: 1 });
    }
  });

  it("keeps names and counts, never what a block says", () => {
    const usage = replyUsage(
      fence(
        '$secret = "hunter2"\nCard("Private title", [Text($secret), Load("/tmp/private.json")])',
      ),
      none,
    );
    expect(JSON.stringify(usage)).not.toMatch(/hunter2|rivate/);
  });

  it("adds up", () => {
    const one = { ...NO_USAGE, ui: 1, components: { Card: { calls: 2, blocks: 1 } } };
    expect(addUsage(one, one)).toMatchObject({
      ui: 2,
      components: { Card: { calls: 4, blocks: 2 } },
    });
  });
});

// GTD Sidebar's auto-settle reads a reply's text. With a ::ui line it can't see
// the block, so the line must say when the block would keep the thread. These are
// the examples its replyKeepReason (gtd-sidebar/lib/last-reply.ts) keeps as a block.
const ASKING =
  `Agents Button-destructive Button Carousel Checklist Choice DateInput Decision-percent
Decision EditableTable FollowUps Form-validated Form Handoff-checks Handoff Input List ListEditor
OptionCards-multi OptionCards Plan Radio Rating Select-cascading Select Slider Stepper
Swatches-long-names Swatches-picker Swatches TextArea Toggle Waiting`.split(/\s+/);

describe("a ::ui line that waits for the user", () => {
  it("covers every gallery example that asks something, and no other", () => {
    const gallery = new URL("../../../gallery/", import.meta.url);
    const asking = readdirSync(gallery)
      .filter((name) => name.endsWith(".ui"))
      .filter((name) =>
        asksUser({ source: readFileSync(new URL(name, gallery), "utf8"), language: "ui" }),
      )
      .map((name) => name.slice(0, -3));
    expect(asking.sort()).toEqual([...ASKING].sort());
  });

  it("covers an app that writes an answer, and no other", () => {
    expect(asksUser({ source: "<a onclick=\"genui.answer('x')\">x</a>", language: "app" })).toBe(
      true,
    );
    expect(asksUser({ source: "<p>Hi</p>", language: "app" })).toBe(false);
  });
});
