// Turns a file into what a spec shows: Load's parsed data, Snippet's text, and
// images and videos as data URLs. Where the file comes from is the reader's
// part: a thread's own files (thread-files.ts) or the plugin's gallery
// (gallery.ts).
import path from "node:path";
import { Effect, Schema } from "effect";
import type { LoadedImage } from "../../contract/files";
import { parseDataFile, type LoadedData } from "../../core/language";
import type { LoadFailure } from "../../core/language/data";

export const MAX_DATA_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;

/** Image types Image(path) may show, by extension; the MIME type is ours, not the file's claim. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};
const VIDEO_TYPES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

/** Why a file can't be shown. */
export class LoadFailed extends Schema.TaggedError<LoadFailed>()("LoadFailed", {
  message: Schema.String,
  /** Its checkout is still being created, so asking again later may succeed. */
  pending: Schema.Boolean,
}) {}

export const refuse = (message: string) => Effect.fail(new LoadFailed({ message, pending: false }));

/** The failure as the page and the agent read it. */
export const loadFailure = ({ message, pending }: LoadFailed): LoadFailure =>
  pending ? { ok: false, error: message, pending } : { ok: false, error: message };

export interface FileContent {
  readonly content: string;
  readonly encoding: "utf8" | "base64";
}

/** Reads one requested path within the roots the reader allows. */
export type FileReader = (
  requested: string,
  maxBytes: number,
) => Effect.Effect<FileContent, LoadFailed>;

/** Whether `target` is `root` or sits below it. */
export function contains(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const extensionOf = (requested: string) => /\.([^./\\]+)$/.exec(requested)?.[1].toLowerCase() ?? "";

/** Whether a file is bytes that UTF-8 would mangle. SVG is text. */
export function isBinary(requested: string): boolean {
  const extension = extensionOf(requested);
  return (
    (Object.hasOwn(IMAGE_TYPES, extension) && extension !== "svg") ||
    Object.hasOwn(VIDEO_TYPES, extension)
  );
}

/** One Load(path) target parsed by extension, or with `raw` (Snippet) its text unparsed. */
export const loadData = (
  read: FileReader,
  requested: string,
  { raw = false }: { raw?: boolean } = {},
): Effect.Effect<LoadedData> =>
  Effect.match(read(requested, MAX_DATA_BYTES), {
    onFailure: loadFailure,
    onSuccess: ({ content, encoding }): LoadedData => {
      if (encoding !== "utf8") return { ok: false, error: "not a text file" };
      if (!raw) return parseDataFile(requested, content);
      return { ok: true, value: content.startsWith("\uFEFF") ? content.slice(1) : content };
    },
  });

/** Reads a file as a data URL, for the extensions in `types` only. */
const loadMedia =
  (types: Readonly<Record<string, string>>, maxBytes: number, noun: string) =>
  (read: FileReader, requested: string): Effect.Effect<LoadedImage> => {
    const extension = extensionOf(requested);
    if (!Object.hasOwn(types, extension)) {
      const known = Object.keys(types).join(", ");
      return Effect.succeed({ ok: false, error: `only ${known} ${noun} can be shown` });
    }
    return Effect.match(read(requested, maxBytes), {
      onFailure: loadFailure,
      onSuccess: ({ content, encoding }): LoadedImage => {
        const base64 =
          encoding === "base64" ? content : Buffer.from(content, "utf8").toString("base64");
        return { ok: true, dataUrl: `data:${types[extension]};base64,${base64}` };
      },
    });
  };

export const loadImage = loadMedia(IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
export const loadVideo = loadMedia(VIDEO_TYPES, MAX_VIDEO_BYTES, "videos");
