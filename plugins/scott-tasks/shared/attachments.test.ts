import { describe, expect, it } from "vitest";
import {
  attachmentDownloadUrl,
  imageUrlSize,
  sizeAttachmentImages,
  unsizedImageAttachmentIds,
} from "./attachments";

const ID = "01M8SWC5ZFMNVT1V5AH1CHXSJK";

describe("sized attachment image URLs", () => {
  it("gives an unsized attachment image in markdown its size", () => {
    const markdown = `Before\n\n![hero.png](${attachmentDownloadUrl(ID)})\n\nAfter`;
    const sized = sizeAttachmentImages(markdown, (id) =>
      id === ID ? { width: 702, height: 361 } : undefined,
    );
    expect(sized).toBe(
      `Before\n\n![hero.png](${attachmentDownloadUrl(ID, { width: 702, height: 361 })})\n\nAfter`,
    );
    expect(imageUrlSize(attachmentDownloadUrl(ID, { width: 702, height: 361 }))).toEqual({
      width: 702,
      height: 361,
    });
  });

  it("leaves sized URLs, unknown attachments, and other links alone", () => {
    const sizedUrl = attachmentDownloadUrl(ID, { width: 10, height: 20 });
    const markdown = `![a](${sizedUrl}) ![b](${attachmentDownloadUrl("01OTHER")}) ![c](https://example.com/c.png)`;
    expect(sizeAttachmentImages(markdown, () => ({ width: 1, height: 1 }))).toBe(
      `![a](${sizedUrl}) ![b](${attachmentDownloadUrl("01OTHER", { width: 1, height: 1 })}) ![c](https://example.com/c.png)`,
    );
    expect(sizeAttachmentImages(markdown, () => undefined)).toBe(markdown);
    expect(imageUrlSize("https://example.com/c.png")).toBeUndefined();
  });

  // BBP-246 review: a URL quoted in code is text the user wrote, and a save would keep the size.
  describe("only image destinations in prose", () => {
    const url = attachmentDownloadUrl(ID);
    const sizedUrl = attachmentDownloadUrl(ID, { width: 4, height: 3 });
    const size = () => ({ width: 4, height: 3 });

    it.each([
      ["an inline code span", `Embed it as \`![shot](${url})\` in the text.`],
      ["a double-backtick span", `Like \`\` ![shot](${url}) \`\` here.`],
      ["a backtick fence", `Example:\n\n\`\`\`md\n![shot](${url})\n\`\`\`\n`],
      ["a tilde fence", `~~~\n![shot](${url})\n~~~`],
      ["an indented block", `Example:\n\n    ![shot](${url})\n`],
      ["a plain link", `[download](${url})`],
      ["a bare URL", `Download from ${url} today.`],
    ])("leaves %s as written", (_name, markdown) => {
      expect(sizeAttachmentImages(markdown, size)).toBe(markdown);
      expect(unsizedImageAttachmentIds(markdown)).toEqual([]);
    });

    it("sizes the image beside the code, and after a fence closes", () => {
      const markdown = [
        `\`![shot](${url})\` and ![shot](${url})`,
        "",
        "```",
        `![shot](${url})`,
        "```",
        "",
        `![after](<${url}> "title")`,
      ].join("\n");
      expect(sizeAttachmentImages(markdown, size)).toBe(
        [
          `\`![shot](${url})\` and ![shot](${sizedUrl})`,
          "",
          "```",
          `![shot](${url})`,
          "```",
          "",
          `![after](<${sizedUrl}> "title")`,
        ].join("\n"),
      );
      expect(unsizedImageAttachmentIds(markdown)).toEqual([ID, ID]);
    });

    it("treats an unclosed backtick as text", () => {
      const markdown = `A stray \` then ![shot](${url})`;
      expect(sizeAttachmentImages(markdown, size)).toBe(`A stray \` then ![shot](${sizedUrl})`);
    });
  });
});
