import { describe, expect, it } from "vite-plus/test";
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

  // BBP-246 review: a URL quoted in code is text the user wrote, and a save would keep the size.
  describe("only image destinations in prose", () => {
    const url = attachmentDownloadUrl(ID);
    const size = () => ({ width: 4, height: 3 });

    it.each([
      ["an inline code span", `Embed it as \`![shot](${url})\` in the text.`],
      ["a double-backtick span", `Like \`\` ![shot](${url}) \`\` here.`],
      ["a backtick fence", `Example:\n\n\`\`\`md\n![shot](${url})\n\`\`\`\n`],
      ["a tilde fence", `~~~\n![shot](${url})\n~~~`],
      ["an indented block", `Example:\n\n    ![shot](${url})\n`],
      ["a plain link", `[download](${url})`],
      ["a bare URL", `Download from ${url} today.`],
      // Review finding 6: only what the editor's Markdown parser reads as an image is one.
      ["a blockquoted tilde fence", `> ~~~\n> ![shot](${url})\n> ~~~`],
      ["a blockquoted backtick fence", `> \`\`\`\n> ![shot](${url})\n> \`\`\``],
      ["an escaped bang", `\\![shot](${url})`],
      ["a fence nested in a list", `- step\n\n  ~~~\n  ![shot](${url})\n  ~~~`],
      ["an indented block after a paragraph", `Example:\n\n    ![shot](${url})\n\nDone.`],
      ["an image in another image's alt text", `![a ![b](${url})](https://example.com/c.png)`],
      ["a raw HTML block", `<div>\n![shot](${url})\n</div>`],
      // A reference-style image is an image, but its URL is not inline, so it keeps its text.
      ["a reference-style image", `![shot][hero]\n\n[hero]: ${url}`],
    ])("leaves %s as written", (_name, markdown) => {
      expect(sizeAttachmentImages(markdown, size)).toBe(markdown);
      expect(unsizedImageAttachmentIds(markdown)).toEqual([]);
    });
  });
});
