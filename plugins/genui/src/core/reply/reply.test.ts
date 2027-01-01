import { describe, expect, it } from "vite-plus/test";
import { mayHaveBlocks, replyBlocks, UI_ID, uiDirective } from "./reply";

const ids = (text: string) =>
  replyBlocks(text).map((block) => (block.kind === "directive" ? block.id : block.language));

describe("a reply's blocks", () => {
  it("reads the line render_ui returns, whether or not it asks", () => {
    for (const asks of [false, true]) {
      const line = uiDirective("abc123defg", asks);
      expect(ids(line)).toEqual(["abc123defg"]);
      expect(line.includes("your turn")).toBe(asks);
    }
    expect(UI_ID.test("abc123defg")).toBe(true);
  });

  it("finds fences and lines in order, with the lines they take", () => {
    const text = 'Intro\n```ui\nCard()\n```\n::ui{id="abc123defg"}\n~~~app\n<p>\n~~~';
    expect(replyBlocks(text)).toMatchObject([
      { kind: "fence", language: "ui", source: "Card()", closed: true, open: 1, close: 3 },
      { kind: "directive", id: "abc123defg", open: 4, close: 4 },
      { kind: "fence", language: "app", source: "<p>", open: 5, close: 7 },
    ]);
  });

  it("leaves a line inside another fence, in a sentence or in an indented block alone", () => {
    for (const text of [
      '```md\n::ui{id="abc123defg"}\n```',
      'The line `::ui{id="abc123defg"}` is copied.',
      '    ::ui{id="abc123defg"}',
      '::uid{id="abc123defg"}',
    ]) {
      expect(replyBlocks(text), text).toEqual([]);
    }
  });

  it("keeps a malformed line, so its reply can be repaired", () => {
    expect(ids("::ui")).toEqual([""]);
    expect(ids("::ui{}")).toEqual([""]);
    expect(ids("::ui{id=abc123defg}")).toEqual(["abc123defg"]);
    expect(ids("::ui{id='abc123defg'}")).toEqual(["abc123defg"]);
  });

  it("marks a fence the reply never closed", () => {
    expect(replyBlocks("```ui\nCard(")).toMatchObject([{ closed: false }]);
  });

  it("tells a reply without blocks by one test", () => {
    expect(mayHaveBlocks("Plain text with ```ts\ncode\n```")).toBe(false);
    expect(mayHaveBlocks('Text\n::ui{id="x"}')).toBe(true);
  });
});
