import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { readImageSize } from "./image-size";

describe("readImageSize", () => {
  it("reads a GIF's size", () => {
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(readImageSize(gif)).toEqual({ width: 320, height: 240 });
  });

  it("reads an extended WebP's size", () => {
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBPVP8X", 8, "ascii");
    webp.writeUIntLE(1279, 24, 3);
    webp.writeUIntLE(719, 27, 3);
    expect(readImageSize(webp)).toEqual({ width: 1280, height: 720 });
  });

  // Fixtures written by avifenc and Pillow; each expected size is the naturalWidth and
  // naturalHeight Chrome decodes from the same file (BBP-246 review).
  const fixture = (name: string) =>
    new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

  it("keeps a JPEG's EXIF orientation when a later XMP segment carries none", () => {
    expect(readImageSize(fixture("exif6-then-xmp.jpg"))).toEqual({ width: 240, height: 320 });
  });

  it.each([
    ["plain.avif", { width: 64, height: 32 }],
    ["alpha.avif", { width: 64, height: 32 }],
    ["rot90.avif", { width: 32, height: 64 }],
    ["rot180.avif", { width: 64, height: 32 }],
    ["big-rot270.avif", { width: 300, height: 400 }],
    ["grid.avif", { width: 256, height: 128 }],
  ])("reads %s's primary image size as Chrome draws it", (name, size) => {
    expect(readImageSize(fixture(name))).toEqual(size);
  });
});
