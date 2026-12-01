/**
 * The displayed pixel size of a PNG, JPEG, GIF, or WebP from its header, so a description can
 * reserve an image's box before the image loads. A JPEG whose EXIF orientation turns it a
 * quarter turn reports its size turned, as browsers draw it. Other formats give undefined.
 */
export interface ImageSize {
  width: number;
  height: number;
}

/** Bytes enough to reach the size in every supported header, EXIF included. */
export const IMAGE_SIZE_HEADER_BYTES = 128 * 1024;

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) >>> 0) + u16be(bytes, offset + 1) * 256 + bytes[offset + 3]!;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function sized(width: number, height: number): ImageSize | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function pngSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return undefined;
  return sized(u32be(bytes, 16), u32be(bytes, 20));
}

function gifSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes.length < 10) return undefined;
  return sized(u16le(bytes, 6), u16le(bytes, 8));
}

function webpSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes.length < 30) return undefined;
  switch (ascii(bytes, 12, 4)) {
    case "VP8 ":
      return sized(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
    case "VP8L": {
      const [b0, b1, b2, b3] = [bytes[21]!, bytes[22]!, bytes[23]!, bytes[24]!];
      return sized(
        1 + (((b1 & 0x3f) << 8) | b0),
        1 + (((b3 & 0x0f) << 10) | (b2 << 2) | (b1 >> 6)),
      );
    }
    case "VP8X":
      return sized(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
    default:
      return undefined;
  }
}

/** The EXIF orientation (1–8) in a JPEG APP1 segment, or 1. */
function exifOrientation(bytes: Uint8Array, start: number, end: number): number {
  if (end - start < 14 || ascii(bytes, start, 6) !== "Exif\0\0") return 1;
  const tiff = start + 6;
  const little = ascii(bytes, tiff, 2) === "II";
  const read16 = (offset: number) => (little ? u16le(bytes, offset) : u16be(bytes, offset));
  const read32 = (offset: number) =>
    little ? read16(offset) + read16(offset + 2) * 0x10000 : u32be(bytes, offset);
  const directory = tiff + read32(tiff + 4);
  if (directory + 2 > end) return 1;
  const entries = read16(directory);
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > end) return 1;
    if (read16(entry) === 0x0112) return read16(entry + 8);
  }
  return 1;
}

function jpegSize(bytes: Uint8Array): ImageSize | undefined {
  let orientation = 1;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = u16be(bytes, offset + 2);
    if (marker === 0xe1) orientation = exifOrientation(bytes, offset + 4, offset + 2 + length);
    // SOF0–SOF15, less DHT (C4), JPG (C8), and DAC (CC), carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = u16be(bytes, offset + 5);
      const width = u16be(bytes, offset + 7);
      return orientation >= 5 ? sized(height, width) : sized(width, height);
    }
    offset += 2 + length;
  }
  return undefined;
}

export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return pngSize(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  if (ascii(bytes, 0, 4) === "GIF8") return gifSize(bytes);
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return webpSize(bytes);
  return undefined;
}
