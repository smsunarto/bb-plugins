import { expect, test } from "vite-plus/test";
import {
  hasImages,
  itemPieces,
  proseOf,
  storedImage,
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
test.each([
  "",
  "\n\n",
  "# Title\r\n\r\nWow! `x!` a < b, Map<string> and ![0][1]?\r\n",
  "![x](https://a.example/a.png) <img src=/a.png>\n\n- ```mermaid\n  A[/one/]-->B\n  ```",
  `See ${image("a")}, \`${image("b")}\` and [it](${image("c").slice(4)}`,
  `~~~\n${image("a")}\n\`\`\`\n${image("b")}\n~~~`,
  `- \`\`\`\n  ${image("a")}\n  \`\`\``,
  `10. \`\`\`md\n    \`\`\` x\n${"    "}${image("a")}`,
  image("a [b] c").replaceAll("\\", ""),
  image("x").replace("[x]", "[x [y]"),
  `\`\`\`\`md\n\`\`\`\n${image("a")}\n\`\`\` x\n\`\`\`\``,
  image("x", "thr_other"),
  image("x", "thr_ME"),
  image("x").replace(ID, ID.toUpperCase()),
  image("x").replace(")", "&next=1)"),
  `${image("a")} ${image("b", "thr_other")}`,
])("text that draws none of this Captain's images is one piece, as written: %j", (text) => {
  expect(itemPieces(text, ME)).toEqual([{ text }]);
  expect(hasImages(text, ME)).toBe(false);
});

test("no Captain owns no image", () => {
  const text = image("x", "");
  expect(itemPieces(text, "")).toEqual([{ text }]);
});

test("images on one line, or on lines in a row, share a row between the texts around them", () => {
  const text = `One\n${image("a")} ${image("b")}\n${image("c")}\nTwo\n\n${image("d")}\n\n${image("e")}`;
  expect(pieces(text)).toEqual(["One", ["a", "b", "c"], "Two\n", ["d"], ["e"]]);
  expect(hasImages(text, ME)).toBe(true);
});

test("every other line keeps its characters and its place", () => {
  const text = `\tOne  \r\n${image("a")}\r\n- \`x\`\r\n\r\n${image("b")}\n\`\`\`\n${image("c")}`;
  const kept = itemPieces(text, ME).flatMap((piece) => ("text" in piece ? [piece.text] : []));
  expect(kept).toEqual(["\tOne  \r", "- `x`\r\n\r", `\`\`\`\n${image("c")}`]);
});

test.each([
  "- ```mermaid\n  A[/one/]-->B\n  ```",
  "1. - ~~~\n     x\n     ~~~",
  "- ```\n\tcode\n  ![in](/no.png)\n  ```",
  "-\t```\n\tcode\n    ```",
  "-     ```\n      code\n      ```",
  "- ```\n  the item ends, and the fence with it\n\nWords",
])("a fence that opens on a list marker's line leaves the image after it alone: %j", (list) => {
  expect(pieces(`${list}\n${image("a")}`)).toEqual([list, ["a"]]);
});

test("each image has its own key, which a failure saved for another one keeps", () => {
  const keys = (failed: { id: string }[]) =>
    itemPieces(`Ab\n${image("a", ME, failed)} ${image("a", ME, failed)}`, ME).flatMap((piece) =>
      "images" in piece ? piece.images.map(({ key }) => key) : [],
    );
  expect(new Set(keys([])).size).toBe(2);
  expect(keys([{ id: ID }])).toEqual(keys([]));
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

test("reads a long hostile text in linear time", () => {
  for (const text of [
    ...["-    ", "*  ", "1.    ", "- ", "-\t", "-    1.   ", " ", "\t", "- ```", "~"].flatMap(
      (part) => {
        const line = part.repeat(50_000 / part.length);
        return [line, `${line}x`, `${line}a \`\`\``, `- \`\`\`\n${line}\n${line}x`];
      },
    ),
    "![\\[".repeat(20_000),
    `${image("a").slice(0, -1)} `.repeat(500),
    "![".repeat(50_000),
    "`".repeat(100_000),
    "`a ".repeat(30_000),
    "![a](".repeat(20_000),
    "```a\n".repeat(30_000),
  ]) {
    const start = performance.now();
    itemPieces(`${text}\n${image("a")}`, ME);
    withImageAddresses(
      `${text}\n${storedImage({ id: ID, caption: "a", width: 1, height: 1 })}`,
      ME,
      [],
    );
    proseOf(text);
    withoutImages(text);
    expect(performance.now() - start, text.slice(0, 40)).toBeLessThan(1_000);
  }
});
