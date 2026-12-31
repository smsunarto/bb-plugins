// Loads the files a spec references with Load(path) and Snippet(path), and
// the images Image(path) shows, so the model points at files instead of
// retyping them. Only the thread's own workspace, its thread storage and the
// host's /tmp (where agents and their tools write screenshots and reports)
// are readable: a spec is model output and must not reach arbitrary files on
// the host. Gallery specs (gallery/*.ui in this plugin) read from gallery/ only.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import type { LoadedImage } from "../../contract/files";
import { parseDataFile, type LoadedData } from "../../core/language";
import type { LoadFailure } from "../../core/language/data";
import { THREAD_STORAGE_PREFIX } from "../../core/reply/file-target";
import {
  isSettingUp,
  SETTING_UP,
  workEnvironment,
} from "../../core/components/project/work-environment";

export const MAX_DATA_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** One way to read a requested file: the root BB confines the read to, and the path in it. */
interface Attempt {
  root: Root;
  target: string;
}

/**
 * The host's /tmp, where agents and their tools write screenshots and
 * reports. BB refuses a root that is a symlink, and macOS's /tmp is one (to
 * /private/tmp), so a /tmp path is read through /private/tmp first and as
 * written second (Linux, where /private/tmp doesn't exist).
 */
function tempAttempts(target: string, hostId: string): Attempt[] {
  if (contains("/private/tmp", target)) return [{ root: { path: "/private/tmp", hostId }, target }];
  if (!contains("/tmp", target)) return [];
  return [
    { root: { path: "/private/tmp", hostId }, target: path.join("/private", target) },
    { root: { path: "/tmp", hostId }, target },
  ];
}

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

export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const VIDEO_TYPES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

interface Root {
  path: string;
  hostId: string;
}

type FileContent = { ok: true; content: string; encoding: "utf8" | "base64" } | LoadFailure;

/** Reads one requested path within its allowed roots; failures are values, never throws. */
type FileReader = (requested: string, maxBytes: number) => Promise<FileContent>;

function contains(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Where a thread's files may be read from. `workspace` is its checkout: its
 * own environment, or for a bb harness thread its first ready work
 * environment. `tempHost` is the only host whose /tmp may be read: the own
 * environment's, else the thread storage's, never a work environment's.
 * `workspaceFailure` says why there is no checkout to read when bb's read
 * failed or bb is still creating it.
 */
export interface ThreadRoots {
  readonly workspace: Root | null;
  readonly storage: Root | null;
  readonly tempHost: string | null;
  readonly workspaceFailure: LoadFailure | null;
}

function rootOf(environment: { path?: unknown; hostId?: unknown } | null | undefined): Root | null {
  return typeof environment?.path === "string" && typeof environment.hostId === "string"
    ? { path: environment.path, hostId: environment.hostId }
    : null;
}

// A block can ask for many files at once. Share only overlapping lookups, never
// yesterday's location (a thread can move), and never across plugin instances.
function sharedRootRead<T>(read: (bb: BbPluginApi, id: string, signal: AbortSignal) => Promise<T>) {
  const pending = new WeakMap<BbPluginApi, Map<string, Promise<T>>>();
  return (bb: BbPluginApi, threadId: string): Promise<T> => {
    let threads = pending.get(bb);
    if (!threads) pending.set(bb, (threads = new Map()));
    const known = threads.get(threadId);
    if (known) return known;
    const result = read(bb, threadId, AbortSignal.timeout(15_000)).finally(() =>
      threads.delete(threadId),
    );
    threads.set(threadId, result);
    return result;
  };
}

const storageRoot = sharedRootRead(async (bb, threadId, signal) => {
  const location = await bb.sdk.threads.storageLocation({ threadId, signal }).catch(() => null);
  return location === null ? null : { path: location.storageRootPath, hostId: location.hostId };
});

const checkoutRoot = sharedRootRead<Omit<ThreadRoots, "storage">>(async (bb, threadId, signal) => {
  const thread = await bb.sdk.threads.get({ threadId, include: "environment", signal });
  const environment = "environment" in thread ? thread.environment : null;
  // While bb creates it, its path may be known and hold nothing yet.
  const settingUpOwn = isSettingUp(environment?.status);
  const own = settingUpOwn ? null : rootOf(environment);
  const tempHost = rootOf(environment)?.hostId ?? null;
  if (own !== null) return { workspace: own, tempHost, workspaceFailure: null };
  // A bb harness thread has no environment of its own: its checkout is its first ready work environment.
  const working = await workEnvironment(bb.sdk, thread, signal);
  const settingUp = settingUpOwn || working.status === "pending";
  return {
    workspace: working.status === "found" ? rootOf(working.environment) : null,
    tempHost,
    workspaceFailure:
      working.status === "failed"
        ? {
            ok: false,
            error: `BB couldn't read the environment this thread works in: ${working.message}`,
          }
        : settingUp
          ? { ok: false, error: SETTING_UP, pending: true }
          : null,
  };
});

/** Only absolute paths need both locations to decide which root owns the file. */
export async function threadRoots(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
): Promise<ThreadRoots> {
  const [checkout, storage] = await Promise.all([
    requested.startsWith(THREAD_STORAGE_PREFIX) ? null : checkoutRoot(bb, threadId),
    requested.startsWith(THREAD_STORAGE_PREFIX) || path.isAbsolute(requested)
      ? storageRoot(bb, threadId)
      : null,
  ]);
  return {
    workspace: checkout?.workspace ?? null,
    workspaceFailure: checkout?.workspaceFailure ?? null,
    storage,
    tempHost: checkout?.tempHost ?? storage?.hostId ?? null,
  };
}

/** Reads one file of the thread's workspace, thread storage or /tmp; failures are values, never throws. */
async function readThreadFile(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
  maxBytes: number,
): Promise<FileContent> {
  let roots: ThreadRoots;
  try {
    roots = await threadRoots(bb, threadId, requested);
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  // "$BB_THREAD_STORAGE/…" is the thread storage the agent writes artifacts
  // to; other relative paths are workspace paths; absolute paths must sit
  // inside one of the two or in /tmp on the environment's host.
  const inside = (root: Root | null, target: string): Attempt[] =>
    root !== null && contains(root.path, target) ? [{ root, target }] : [];
  let attempts: Attempt[];
  if (requested.startsWith(THREAD_STORAGE_PREFIX)) {
    const root = roots.storage;
    attempts =
      root === null
        ? []
        : inside(root, path.resolve(root.path, requested.slice(THREAD_STORAGE_PREFIX.length)));
  } else if (path.isAbsolute(requested)) {
    const target = path.resolve(requested);
    attempts = [...inside(roots.storage, target), ...inside(roots.workspace, target)].slice(0, 1);
    if (attempts.length === 0 && roots.tempHost !== null)
      attempts = tempAttempts(target, roots.tempHost);
  } else {
    const root = roots.workspace;
    attempts = root === null ? [] : inside(root, path.resolve(root.path, requested));
  }
  if (
    attempts.length === 0 &&
    roots.workspaceFailure !== null &&
    !requested.startsWith(THREAD_STORAGE_PREFIX)
  ) {
    return roots.workspaceFailure;
  }
  if (attempts.length === 0) {
    return {
      ok: false,
      error:
        "only files in this thread's workspace, its thread storage or /tmp can be loaded. Copy the artifact into $BB_THREAD_STORAGE on the thread's host and reference $BB_THREAD_STORAGE/<filename>; files on other machines must be transferred first",
    };
  }
  let first: FileContent | undefined;
  for (const attempt of attempts) {
    const file = await readInRoot(bb, attempt, maxBytes);
    if (file.ok) return file;
    first ??= file;
  }
  return first!;
}

async function readInRoot(
  bb: BbPluginApi,
  { root, target }: Attempt,
  maxBytes: number,
): Promise<FileContent> {
  try {
    const result = await bb.sdk.files.read({
      path: target,
      rootPath: root.path,
      hostId: root.hostId,
    });
    if (!("content" in result)) return { ok: false, error: "the file could not be read" };
    if (result.sizeBytes > maxBytes) {
      return { ok: false, error: `${result.sizeBytes} bytes is over the ${maxBytes}-byte limit` };
    }
    return { ok: true, content: result.content, encoding: result.contentEncoding };
  } catch (cause) {
    const status =
      typeof cause === "object" && cause !== null && "status" in cause ? cause.status : null;
    return {
      ok: false,
      error:
        status === 404 ? "file not found" : cause instanceof Error ? cause.message : String(cause),
    };
  }
}

async function loadWith(read: FileReader, requested: string, raw: boolean): Promise<LoadedData> {
  const file = await read(requested, MAX_DATA_BYTES);
  if (!file.ok) return file;
  if (file.encoding !== "utf8") return { ok: false, error: "not a text file" };
  if (!raw) return parseDataFile(requested, file.content);
  return {
    ok: true,
    value: file.content.startsWith("\uFEFF") ? file.content.slice(1) : file.content,
  };
}

/**
 * Reads an image or audio file as a data URL. Only `types` (by extension) are
 * read, typed by us rather than by the file's claim, up to `maxBytes`.
 */
async function loadMediaWith(
  read: FileReader,
  requested: string,
  types: Readonly<Record<string, string>>,
  maxBytes: number,
  noun: string,
): Promise<LoadedImage> {
  const extension = /\.([^./\\]+)$/.exec(requested)?.[1].toLowerCase();
  if (extension === undefined || !Object.hasOwn(types, extension)) {
    return { ok: false, error: `only ${Object.keys(types).join(", ")} ${noun} can be shown` };
  }
  const file = await read(requested, maxBytes);
  if (!file.ok) return file;
  // Binary files arrive base64-encoded; text formats such as SVG may arrive as UTF-8.
  const base64 =
    file.encoding === "base64"
      ? file.content
      : Buffer.from(file.content, "utf8").toString("base64");
  return { ok: true, dataUrl: `data:${types[extension]};base64,${base64}` };
}

/**
 * Reads one Load(path) target for a thread, parsed by extension, or with
 * `raw` (Snippet) as its text unparsed. Failures are values, never throws.
 */
export function loadThreadFile(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
  { raw = false }: { raw?: boolean } = {},
): Promise<LoadedData> {
  return loadWith(
    (target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes),
    requested,
    raw,
  );
}

/** Reads one Image(path) file for a thread as a data URL. Failures are values, never throws. */
export function loadThreadImage(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
): Promise<LoadedImage> {
  const read: FileReader = (target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes);
  return loadMediaWith(read, requested, IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
}

const packageRoot = instructionFiles(import.meta.url).root;

/** A path in this plugin's package, from the source tree and from the built bundle alike. */
export function packagePath(...parts: string[]): string {
  return path.join(packageRoot, ...parts);
}

function galleryDir(): string {
  return packagePath("gallery");
}

let sketchFont: Promise<string> | null = null;

/** Excalifont (Latin) as a data URL, for Excalidraw-style diagrams; read once. */
export function sketchFontDataUrl(): Promise<string> {
  sketchFont ??= readFile(packagePath("assets", "fonts", "Excalifont-Regular-latin.woff2")).then(
    (bytes) => `data:font/woff2;base64,${bytes.toString("base64")}`,
  );
  return sketchFont;
}

const GALLERY_SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ui$/;

/** The gallery's example specs, by file name. */
export async function listGallery(): Promise<string[]> {
  const entries = await readdir(galleryDir(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && GALLERY_SPEC.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function readGallerySpec(name: string): Promise<string> {
  if (!GALLERY_SPEC.test(name)) throw new Error(`not a gallery spec: ${name}`);
  return readFile(path.join(galleryDir(), name), "utf8");
}

/**
 * Every example spec's name, with the sources of those `scope` shows: ""
 * for all of them (the index), a component name for its examples, or one
 * example's name without `.ui`. A spec that can't be read is listed without a
 * source.
 */
export async function readGallery(
  scope = "",
): Promise<{ names: string[]; sources: Record<string, string> }> {
  const names = await listGallery();
  const wanted = names.filter((name) => {
    const base = name.replace(/\.ui$/, "");
    return scope === "" || base === scope || base.split("-")[0] === scope;
  });
  const read = await Promise.allSettled(wanted.map((name) => readGallerySpec(name)));
  const sources: Record<string, string> = {};
  read.forEach((result, index) => {
    if (result.status === "fulfilled") sources[wanted[index]] = result.value;
  });
  return { names, sources };
}

/** Gallery specs Load and show files relative to gallery/, and nothing outside it. */
async function readGalleryFile(requested: string, maxBytes: number): Promise<FileContent> {
  const root = galleryDir();
  const target = path.resolve(root, requested);
  if (path.isAbsolute(requested) || !contains(root, target)) {
    return { ok: false, error: "gallery specs can only load files in gallery/" };
  }
  try {
    const { size } = await stat(target);
    if (size > maxBytes)
      return { ok: false, error: `${size} bytes is over the ${maxBytes}-byte limit` };
    const extension = /\.([^./\\]+)$/.exec(requested)?.[1].toLowerCase() ?? "";
    // Text formats (svg) stay UTF-8; everything else is bytes, which UTF-8 would mangle.
    const binary =
      (Object.hasOwn(IMAGE_TYPES, extension) && extension !== "svg") ||
      Object.hasOwn(VIDEO_TYPES, extension);
    const content = await readFile(target);
    return binary
      ? { ok: true, content: content.toString("base64"), encoding: "base64" }
      : { ok: true, content: content.toString("utf8"), encoding: "utf8" };
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
    return {
      ok: false,
      error:
        code === "ENOENT"
          ? "file not found"
          : cause instanceof Error
            ? cause.message
            : String(cause),
    };
  }
}

export function loadGalleryFile(
  requested: string,
  { raw = false }: { raw?: boolean } = {},
): Promise<LoadedData> {
  return loadWith(readGalleryFile, requested, raw);
}

export function loadGalleryImage(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
}

export function loadGalleryVideo(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, VIDEO_TYPES, MAX_VIDEO_BYTES, "videos");
}
