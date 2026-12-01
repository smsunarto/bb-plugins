/**
 * The displayed pixel size of a PNG, JPEG, GIF, WebP, or AVIF from its header, so a description
 * can reserve an image's box before the image loads. A JPEG whose EXIF orientation, or an AVIF
 * whose rotation, turns it a quarter turn reports its size turned, as browsers draw it. Other
 * formats give undefined.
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

/**
 * The EXIF orientation (1–8) in a JPEG APP1 segment, or undefined when the segment carries none:
 * an XMP packet is an APP1 segment too, and must not undo an earlier EXIF orientation.
 */
function exifOrientation(bytes: Uint8Array, start: number, end: number): number | undefined {
  if (end - start < 14 || ascii(bytes, start, 6) !== "Exif\0\0") return undefined;
  const tiff = start + 6;
  const little = ascii(bytes, tiff, 2) === "II";
  const read16 = (offset: number) => (little ? u16le(bytes, offset) : u16be(bytes, offset));
  const read32 = (offset: number) =>
    little ? read16(offset) + read16(offset + 2) * 0x10000 : u32be(bytes, offset);
  const directory = tiff + read32(tiff + 4);
  if (directory + 2 > end) return undefined;
  const entries = read16(directory);
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > end) return undefined;
    if (read16(entry) === 0x0112) return read16(entry + 8);
  }
  return undefined;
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
    if (marker === 0xe1) {
      orientation = exifOrientation(bytes, offset + 4, offset + 2 + length) ?? orientation;
    }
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

interface Box {
  type: string;
  /** Where the box's content starts, after its header. */
  start: number;
  end: number;
}

/** The ISO BMFF boxes laid end to end in `bytes[start, end)`. */
function boxesIn(bytes: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = u32be(bytes, offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end || u32be(bytes, offset + 8) !== 0) return boxes;
      size = u32be(bytes, offset + 12);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header) return boxes;
    boxes.push({
      type: ascii(bytes, offset + 4, 4),
      start: offset + header,
      end: Math.min(offset + size, end),
    });
    offset += size;
  }
  return boxes;
}

function child(boxes: readonly Box[], type: string): Box | undefined {
  return boxes.find((box) => box.type === type);
}

/** The 1-based `ipco` property indices `ipma` associates with an item. */
function itemProperties(bytes: Uint8Array, ipma: Box, itemId: number): number[] {
  const version = bytes[ipma.start]!;
  const wideIndex = (bytes[ipma.start + 3]! & 1) === 1;
  let offset = ipma.start + 4;
  const entries = u32be(bytes, offset);
  offset += 4;
  for (let entry = 0; entry < entries && offset < ipma.end; entry++) {
    const id = version < 1 ? u16be(bytes, offset) : u32be(bytes, offset);
    offset += version < 1 ? 2 : 4;
    const count = bytes[offset]!;
    offset += 1;
    const indices: number[] = [];
    for (let index = 0; index < count; index++) {
      indices.push(wideIndex ? u16be(bytes, offset) & 0x7fff : bytes[offset]! & 0x7f);
      offset += wideIndex ? 2 : 1;
    }
    if (id === itemId) return indices;
  }
  return [];
}

/** An AVIF's primary image size from its `ispe` property, turned by its `irot` rotation. */
function avifSize(bytes: Uint8Array): ImageSize | undefined {
  const meta = child(boxesIn(bytes, 0, bytes.length), "meta");
  if (!meta) return undefined;
  const inMeta = boxesIn(bytes, meta.start + 4, meta.end);
  const pitm = child(inMeta, "pitm");
  const iprp = child(inMeta, "iprp");
  if (!pitm || !iprp) return undefined;
  const primary =
    bytes[pitm.start] === 0 ? u16be(bytes, pitm.start + 4) : u32be(bytes, pitm.start + 4);
  const inIprp = boxesIn(bytes, iprp.start, iprp.end);
  const ipco = child(inIprp, "ipco");
  const ipma = child(inIprp, "ipma");
  if (!ipco || !ipma) return undefined;
  const properties = boxesIn(bytes, ipco.start, ipco.end);
  const associated = itemProperties(bytes, ipma, primary).flatMap(
    (index) => properties[index - 1] ?? [],
  );
  const ispe = child(associated, "ispe");
  if (!ispe || ispe.start + 12 > ispe.end) return undefined;
  const width = u32be(bytes, ispe.start + 4);
  const height = u32be(bytes, ispe.start + 8);
  const irot = child(associated, "irot");
  const quarterTurns = irot ? bytes[irot.start]! & 0x3 : 0;
  return quarterTurns % 2 === 1 ? sized(height, width) : sized(width, height);
}

function isAvif(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return false;
  const end = Math.min(u32be(bytes, 0), bytes.length);
  const brands = [ascii(bytes, 8, 4)];
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, 4));
  return brands.includes("avif") || brands.includes("avis");
}

export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return pngSize(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  if (ascii(bytes, 0, 4) === "GIF8") return gifSize(bytes);
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return webpSize(bytes);
  if (isAvif(bytes)) return avifSize(bytes);
  return undefined;
}
