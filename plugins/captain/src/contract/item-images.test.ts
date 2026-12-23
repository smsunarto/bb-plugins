import { expect, test } from "vitest";
import {
  imageCaptions,
  imageCount,
  readItemText,
  storedImage,
  withImageAddresses,
  withoutImages,
} from "./item-images.ts";

const ME = "thr_me";
const ID = "a".repeat(64);
const image = (caption: string, width = 800, height = 450, captain = ME) =>
  withImageAddresses(storedImage({ id: ID, caption, width, height }), captain);
/** The text bb's Markdown gets, with `[n]` for the marker of row n. */
const shown = (text: string) =>
  readItemText(text, ME).text.replace(/`\u2063captain-images-(\d+)\u2063`/gu, "[$1]");
const rows = (text: string) =>
  readItemText(text, ME).rows.map(({ images, block }) =>
    [block ? "block" : "inline"].concat(images.map(({ caption }) => caption)),
  );

test("text without images reaches bb's Markdown unchanged", () => {
  const text =
    "# Title\n\nWow! [link](https://a.example) `x!` a < b\n\n```mermaid\ngraph TD\nA-->B\n```";
  expect(readItemText(text, ME)).toEqual({ text, rows: [] });
});

test("images on one line, or on lines of one paragraph, share a row", () => {
  const text = `One\n\n${image("a")} ${image("b")}\n${image("c")}\n\nTwo\n\n${image("d")}`;
  expect(shown(text)).toBe("One\n\n[0]\n\nTwo\n\n[1]");
  expect(rows(text)).toEqual([
    ["block", "a", "b", "c"],
    ["block", "d"],
  ]);
  expect(imageCount(text, ME)).toBe(4);
});

test("an image among words stays among them, and one in a list or a quote keeps its line", () => {
  expect(rows(`See ${image("a")} here`)).toEqual([["inline", "a"]]);
  expect(rows(`- ${image("a")}\n> ${image("b")}\n1. ${image("c")}`)).toEqual([
    ["block", "a"],
    ["block", "b"],
    ["block", "c"],
  ]);
});

test("a caption keeps every character, and none of them mean anything", () => {
  const caption = 'It\'s [a] "b" `c` <img src=x> \\ ](https://evil.example)';
  const text = image(caption);
  expect(rows(text)).toEqual([["block", caption]]);
  expect(shown(text)).toBe("[0]");
  expect(imageCaptions(`Look: ${text}`)).toBe(`Look: ${caption}`);
  expect(withoutImages(storedImage({ id: ID, caption: "", width: 1, height: 1 }))).toBe(
    "[image: no caption]",
  );
});

const OTHER = image("theirs", 800, 450, "thr_other");
test.each([
  ["a remote image", "![x](https://evil.example/a.png)"],
  ["an image with a title", '![x](https://evil.example/a.png "t")'],
  ["a reference image", "![x][y]\n\n[y]: https://evil.example/a.png"],
  ["a short reference image", "![x]\n\n[x]: https://evil.example/a.png"],
  ["another plugin's route", "![x](/api/v1/plugins/other/http/a.png)"],
  ["another Captain's image", OTHER],
  ["Captain's report route", "![x](/api/v1/plugins/captain/http/evidence?captainId=thr_me)"],
  ["an image with more in its address", image("x").replace(")", "&next=https://evil.example)")],
  ["an image in a link", "[![x](https://evil.example/a.png)](https://a.example)"],
  ["doubled marks", "!![x](https://evil.example/a.png)"],
])("%s becomes a link, which loads nothing until it is pressed", (_, text) => {
  expect(rows(text)).toEqual([]);
  expect(shown(text)).not.toMatch(/!\[/u);
});

test.each([
  "<img src=https://evil.example/a.png>",
  "<IMG\nsrc=https://evil.example/a.png>",
  "<image src=https://evil.example/a.png>",
  "<picture><source srcset=https://evil.example/a.png></picture>",
  "<video poster=https://evil.example/a.png></video>",
  "<iframe src=https://evil.example></iframe>",
  "<svg><image href=https://evil.example/a.png /></svg>",
  "<link rel=stylesheet href=https://evil.example/a.css>",
  "<style>@import 'https://evil.example/a.css'</style>",
])("%s shows as text", (text) => {
  expect(shown(text)).not.toMatch(
    /<\/?(?:img|image|picture|source|video|iframe|svg|link|style)\b/iu,
  );
  expect(shown(text).replaceAll("\u2060", "")).toBe(text);
});

test.each([
  "style A fill:url(https://evil.example/a.svg)",
  'A["<img src=https://evil.example/a.png>"]',
  'A@{ img: "https://evil.example/a.png" }',
  "%%{init: {'themeCSS': '@import \"https://evil.example/a.css\"'}}%%",
])("a diagram that could load an address shows as its source: %s", (line) => {
  const text = "```mermaid\ngraph TD\n" + line + "\n```";
  expect(shown(text)).not.toContain("mermaid");
  expect(shown(text).replaceAll("\u2060", "")).toBe(text);
});

test("an image in code stays code", () => {
  const text = "`" + image("a") + "`\n\n~~~\n" + image("b") + "\n~~~";
  expect(rows(text)).toEqual([]);
  expect(shown(text).replaceAll("\u2060", "")).toBe(text);
});

test("reads a long text in linear time", () => {
  const start = performance.now();
  for (const text of [
    "![".repeat(50_000),
    "`".repeat(100_000),
    "<img ".repeat(20_000),
    "![a](".repeat(20_000),
  ])
    readItemText(text, ME);
  expect(performance.now() - start).toBeLessThan(2_000);
});
