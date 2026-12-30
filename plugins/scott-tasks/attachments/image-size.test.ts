import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { readImageSize } from "./image-size";

function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(1))),
  ]);
}

/** A JPEG with an APP1 EXIF orientation and a baseline SOF0 frame header. */
function jpeg(width: number, height: number, orientation: number): Uint8Array {
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08, // big-endian TIFF, IFD at 8
    0x00,
    0x01, // one entry
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif]);
  const sof = Buffer.from([
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    0x01,
    0x22,
    0x00,
    0x02,
    0x11,
    0x01,
    0x03,
    0x11,
    0x01,
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof]);
}

describe("readImageSize", () => {
  it("reads a PNG's size from its header", () => {
    expect(readImageSize(png(702, 361))).toEqual({ width: 702, height: 361 });
  });

  it("reads a GIF's size", () => {
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(readImageSize(gif)).toEqual({ width: 320, height: 240 });
  });

  it("reads a JPEG's size and turns it as EXIF orientation draws it", () => {
    expect(readImageSize(jpeg(4032, 3024, 1))).toEqual({ width: 4032, height: 3024 });
    expect(readImageSize(jpeg(4032, 3024, 6))).toEqual({ width: 3024, height: 4032 });
  });

  it("reads an extended WebP's size", () => {
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBPVP8X", 8, "ascii");
    webp.writeUIntLE(1279, 24, 3);
    webp.writeUIntLE(719, 27, 3);
    expect(readImageSize(webp)).toEqual({ width: 1280, height: 720 });
  });

  it("gives no size for other bytes", () => {
    expect(readImageSize(Buffer.from("not an image"))).toBeUndefined();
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
