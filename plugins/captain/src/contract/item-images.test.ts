// @vitest-environment jsdom
import { expect, test } from "vitest";
import {
  hasImages,
  itemPieces,
  storedImage,
  strayImage,
  withImageAddresses,
  withoutImages,
} from "./item-images.ts";

const ME = "thr_me";
const ID = "a".repeat(64);
const image = (caption: string, captain = ME, failed: { id: string }[] = []) =>
  withImageAddresses(storedImage({ id: ID, caption, width: 800, height: 450 }), captain, failed);
/** Each text as it is, and each row of images as the list of its captions. */
const pieces = (text: string, captain = ME) =>
  itemPieces(text, captain).map((piece) =>
    "text" in piece ? piece.text : piece.images.map(({ caption }) => caption),
  );
/** Everything bb's Markdown would be given to draw. */
const drawn = (text: string) =>
  itemPieces(text, ME)
    .map((piece) => ("text" in piece ? piece.text : ""))
    .join("\n");

test("text without images reaches bb's Markdown unchanged", () => {
  const text = [
    "# Title\r\n\r\nWow! [link](https://a.example) `x!` a < b, Map<string> and ![0][1]?",
    "Set `src/app/banner.tsx` and `url(x)`.\n\n```mermaid\ngraph TD\nA[one<br/>two]-->B\n```",
    "`<b>` \\![x](/y.png)\n\n```html\n<b>bold</b>\n```",
  ];
  expect(pieces(text[0]!.replace("![0][1]", ""))).toEqual([text[0]!.replace("![0][1]", "")]);
  expect(pieces(text[1]!)).toEqual([text[1]]);
  expect(pieces(text[2]!)).toEqual([text[2]]);
});

test("images on one line, or on lines in a row, share a row between the texts around them", () => {
  const text = `One\n${image("a")} ${image("b")}\n${image("c")}\nTwo\n\n${image("d")}\n\n${image("e")}`;
  expect(pieces(text)).toEqual(["One", ["a", "b", "c"], "Two\n", ["d"], ["e"]]);
  expect(hasImages(text)).toBe(true);
});

test("Windows line endings change nothing", () => {
  const text = `One\n\n${image("a")}\n${image("b")}\n\nTwo`;
  expect(itemPieces(text.replaceAll("\n", "\r\n"), ME)).toEqual(itemPieces(text, ME));
});

test("a caption keeps every character, and none of them mean anything", () => {
  const caption = 'It\'s [a] "b" `c` <img src=x> \\ ](https://evil.example)';
  expect(pieces(`${image(caption)}\n${image("`")}`)).toEqual([[caption, "`"]]);
  expect(withoutImages(storedImage({ id: ID, caption: "[a]", width: 1, height: 1 }))).toBe(
    "[image: [a]]",
  );
  expect(withoutImages(storedImage({ id: ID, caption: "", width: 1, height: 1 }))).toBe("[image]");
});

test("a saved failure reaches the image and leaves its address alone", () => {
  const read = (failed: { id: string }[]) =>
    itemPieces(image("a", ME, failed), ME).flatMap((piece) =>
      "images" in piece ? piece.images : [],
    )[0]!;
  expect(read([]).failed).toBe(false);
  expect(read([{ id: ID }]).failed).toBe(true);
  expect(read([{ id: ID }]).src).toBe(read([]).src);
});

test.each([
  ["another Captain's image", image("x", "thr_other"), ME],
  ["a Captain whose ID differs only in case", image("x", "thr_ME"), ME],
  ["an upper-case hash", image("x").replace(ID, ID.toUpperCase()), ME],
  ["no Captain", image("x", ""), ""],
  ["an address with more in it", image("x").replace(")", "&next=1)"), ME],
  ["an image among words", `See ${image("x")} here`, ME],
])("%s is no image of this item", (_, text, captain) => {
  expect(itemPieces(text, captain)).toEqual([{ text: text.replace("![", "&#33;[") }]);
});

const EVIL = "https://evil.example/a.png";
test.each([
  ["a remote image", `![x](${EVIL})`],
  ["a reference image", `![x][y]\n\n[y]: ${EVIL}`],
  ["a short reference image", `![x]\n\n[x]: ${EVIL}`],
  ["another plugin's route", "![x](/api/v1/plugins/other/http/a.png)"],
  ["an image in a link", `[![x](${EVIL})](https://a.example)`],
  ["doubled marks", `!![x](${EVIL})`],
  ["an escaped backslash before one", `\\\\![x](${EVIL})`],
  ["one after a code span that opens another", `\`![\` ![x](${EVIL})`],
  ["one between images of this item", `${image("a")}\n![x](${EVIL})\n${image("b")}`],
  ["one past a quoted fence that ended", `> \`\`\`\n> code\n\n![x](${EVIL})`],
  ["an HTML image", `<img src=${EVIL}>`],
  ["an HTML image over two lines", `<IMG\nsrc=${EVIL}>`],
  ["what HTML reads as an image", `<image src="${EVIL}">`],
  ["a picture", `<picture><source srcset="${EVIL}"></picture>`],
  ["a video", `<video poster="${EVIL}"></video>`],
  ["a tag after a code span", `\`![\` <img src=${EVIL}>](/api/v1/x)`],
  ["a diagram in HTML", '<pre><code class="language-mermaid">graph TD</code></pre>'],
])("%s does not load", (_, text) => {
  // The backslash that ends a pair does not escape the mark after it.
  expect(drawn(text)).not.toMatch(/!\[|<(?:img|image|source|video|code class)\b/iu);
});

test.each([
  `A["<img src=${EVIL}>"]`,
  `A@{ img: "${EVIL}" }`,
  `%%{init: {"themeCSS": "a { background: image-set('${EVIL}' 1x) }"}}%%`,
  `style A fill:url(${EVIL})`,
  'A["#60;img src=x#62;"]',
])("a diagram that names an address shows as its source: %s", (line) => {
  const body = `\ngraph TD\n${line}\n\`\`\``;
  expect(pieces(`\`\`\`mermaid${body}`)).toEqual([`\`\`\`mmd${body}`]);
});

test("a diagram that names none is drawn, whatever the text around it says", () => {
  const text = "Updated `src/app/a.tsx`, `<img>` and url(x):\n\n```mermaid\ngraph TD\nA-->B\n```";
  expect(drawn(text)).toContain("```mermaid\ngraph TD\nA-->B\n```");
});

test("code shows the characters its writer typed", () => {
  const block = `~~~html\n<img src="${EVIL}"> \`\`\` ![x](${EVIL})\n${image("a")}\n~~~`;
  expect(pieces(`Before\n\n${block}\n\nAfter`)).toEqual(["Before\n", block, "\nAfter"]);
  // Drawn as the same code, by entities, as bb would read the tag in it as HTML after a stray backtick.
  const [span] = pieces("Use `<img src=x>` here");
  const text = new DOMParser().parseFromString(String(span), "text/html").body.textContent;
  expect(text).toBe("Use <img src=x> here");
});

test("only an image that shares its line, or does not parse, is astray", () => {
  const written = /!\[([^\]]*)\]\((\S+)\)/gu;
  const astray = (text: string) => strayImage(text, written);
  expect(astray("a\n![x](/a.png) ![y](/b.png)\nb")).toBeNull();
  expect(astray("Map<string>, <img>, ![0][1], `![x](/a.png)` and \\![x](/a.png)")).toBeNull();
  expect(astray("```\nSee ![x](/a.png)\n```")).toBeNull();
  for (const line of ["See ![x](/a.png)", "- ![x](/a.png)", "> ![x](/a.png)", "| ![x](/a.png) |"])
    expect(astray(`ok\n\n${line}`)).toBe("![x](/a.png)");
  expect(astray("![x](/a b.png)")).toBe("![x](/a b.png)");
});

test("reads a long text in linear time", () => {
  const start = performance.now();
  for (const text of [
    "![".repeat(50_000),
    "`".repeat(100_000),
    "`a ".repeat(30_000),
    "<img ".repeat(20_000),
    "![a](".repeat(20_000),
    "> ".repeat(50_000),
  ])
    itemPieces(text, ME);
  expect(performance.now() - start).toBeLessThan(3_000);
});
