import { describe, expect, it } from "vitest";
import { attachmentDownloadUrl, imageUrlSize, sizeAttachmentImages } from "./attachments";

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
});
