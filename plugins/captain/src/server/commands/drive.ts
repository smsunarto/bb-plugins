import { cliCommand } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { readCallerFile } from "../caller.ts";
import {
  CREW_DRIVE_DIR,
  TMP_DRIVE_DIR,
  DRIVE_FILE_MAX_BYTES,
  DrivePathError,
  inCrewDir,
  resolveDrivePath,
} from "../drive.ts";
import { stripUnsafeText } from "../../core/link.ts";
import { driveTag } from "../../contract/rpc.ts";
import { listOutside, purgeDrive, type Outside, type Purged, type Tally } from "../drive-purge.ts";
import { render, refuseWith, type Item } from "../output.ts";
import { driveSignature } from "../overview.ts";
import {
  CAPTAIN_JSON_OPTIONS,
  JSON_OPTION,
  ensureStorageRoot,
  runCaptainCommand,
  type CommandDeps,
} from "./deps.ts";

const PATH = {
  name: "path",
  required: true,
  description: "A path inside the Captain's Drive, such as CREW.md or roles/review.md",
} as const;

/** The Drive reference prefix `--steps-file` takes, such as `drive:crew/BBP-1-steps.json`. */
export const DRIVE_REF = "drive:";

async function resolveDriveFile(
  deps: CommandDeps,
  captainId: string,
  path: string,
  example = "CREW.md",
): Promise<{ file: string; driveDir: string }> {
  const root = await ensureStorageRoot(deps);
  if (root === null) {
    refuseWith("the bb server's machine has no thread storage yet", "bb host list");
  }
  const driveDir = join(root, captainId);
  try {
    return { file: resolveDrivePath(driveDir, path), driveDir };
  } catch (error) {
    if (!(error instanceof DrivePathError)) throw error;
    refuseWith(error.message, `pass a path inside the Drive, such as ${example}`);
  }
}

async function readDriveChecked(
  deps: CommandDeps,
  captainId: string,
  path: string,
  fixes: { example: string; missing: string; oversized: string },
): Promise<{ content: string; size: number }> {
  const { file } = await resolveDriveFile(deps, captainId, path, fixes.example);
  const size = deps.drive.size(file);
  if (size === null) {
    refuseWith(`${path} is not in the Drive`, fixes.missing);
  }
  if (size > DRIVE_FILE_MAX_BYTES) {
    refuseWith(`${path} is over ${DRIVE_FILE_MAX_BYTES} bytes`, fixes.oversized);
  }
  return { content: deps.drive.read(file) ?? "", size };
}

/**
 * A file's text from a Captain's Drive, by its Drive-relative path, with the
 * containment rules `bb captain drive read` applies: no absolute path, `..`
 * or symlink out of the Drive. Refuses a missing or oversized file.
 */
export async function readDriveText(
  deps: CommandDeps,
  captainId: string,
  path: string,
): Promise<string> {
  const { content } = await readDriveChecked(deps, captainId, path, {
    example: "crew/KEY-steps.json",
    missing: "bb captain drive read crew",
    oversized: "trim it",
  });
  return content;
}

export function driveReadCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Print a file from the Captain's Drive, from any machine",
    positionals: [PATH],
    options: CAPTAIN_JSON_OPTIONS,
    run(input, ctx) {
      const json = input.options.json;
      return runCaptainCommand(
        deps,
        "captain drive read",
        ctx,
        { ...input.options, crew: true },
        async ({ captain }) => {
          const path = input.positionals.path;
          const { content, size } = await readDriveChecked(deps, captain.threadId, path, {
            example: "CREW.md",
            missing: "bb captain drive read CREW.md",
            oversized: "read it by path on the server's machine",
          });
          if (!json) return { exitCode: 0, stdout: content };
          return render(
            [{ id: path, ok: true, state: "read", data: { bytes: size, content } }],
            json,
          );
        },
      );
    },
  });
}

export function driveWriteCommand(deps: CommandDeps) {
  return cliCommand({
    summary: `Write a file into the Captain's Drive, from any machine; crew write only under ${CREW_DRIVE_DIR}/`,
    positionals: [PATH],
    options: {
      file: {
        type: "string",
        placeholder: "path",
        aliases: ["from", "source"],
        description: "Read the content from this UTF-8 file on the invoking machine",
      },
      content: {
        type: "string",
        placeholder: "text",
        aliases: ["text", "body"],
        description: "The content inline; use --file for anything past one line",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    constraints: [{ kind: "exactly-one", options: ["file", "content"] }],
    run(input, ctx) {
      const json = input.options.json;
      return runCaptainCommand(
        deps,
        "captain drive write",
        ctx,
        { ...input.options, crew: true },
        async ({ captain, crew }) => {
          const path = input.positionals.path;
          const { file: target, driveDir } = await resolveDriveFile(deps, captain.threadId, path);
          // The Drive's rules steer the crew, so crew write only their own folder.
          if (crew && !inCrewDir(driveDir, target)) {
            refuseWith(
              `crew write only under ${CREW_DRIVE_DIR}/ in the Drive, not ${path}`,
              `write to ${CREW_DRIVE_DIR}/<file>, or report the change to your Captain`,
            );
          }
          const source = input.options.file;
          const content =
            source === undefined
              ? (input.options.content ?? "")
              : await readCallerFile(deps.bb, ctx, source);
          const bytes = Buffer.byteLength(content);
          if (bytes > DRIVE_FILE_MAX_BYTES) {
            refuseWith(`content is over ${DRIVE_FILE_MAX_BYTES} bytes`, "write a smaller file");
          }
          deps.drive.write(target, content);
          if (deps.registry.driveBaseline(captain.threadId) !== undefined) {
            deps.registry.setDriveBaseline(
              captain.threadId,
              await deps.run(driveSignature(deps, captain.threadId)),
            );
          }
          deps.bb.rpc.experimental_invalidate([driveTag(captain.threadId)]);
          return render(
            [{ id: path, ok: true, state: "written", detail: `${bytes} bytes`, data: { bytes } }],
            json,
          );
        },
      );
    },
  });
}

/**
 * Folders listed one by one; the rest are one row, so a full Drive still prints a short
 * list. `--json` lists every folder outside, since the sweep has to look at each.
 */
const PURGE_ROWS = 20;

function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const power = Math.min(4, Math.floor(Math.log10(bytes) / 3));
  return `${(bytes / 1000 ** power).toFixed(1)} ${["B", "kB", "MB", "GB", "TB"][power]}`;
}
const tallyText = ({ files, bytes }: Tally) =>
  `${files} ${files === 1 ? "file" : "files"}, ${sizeText(bytes)}`;
/** A name from the disk on one line: crew choose names in the Drive. `--json` has the exact `path`. */
const nameText = (path: string) => stripUnsafeText(path, "?").slice(0, 120);

/** The largest rows, then one that sums up the rest. */
function largest<T extends Tally & { path: string }>(
  rows: readonly T[],
  state: string,
  item: (row: T) => Item,
  limit = PURGE_ROWS,
): Item[] {
  const sorted = [...rows].sort(
    (a, b) => b.bytes - a.bytes || b.files - a.files || a.path.localeCompare(b.path),
  );
  const rest = sorted.slice(limit);
  if (rest.length === 0) return sorted.map(item);
  const sum = { files: 0, bytes: 0 };
  for (const { files, bytes } of rest) {
    sum.files += files;
    sum.bytes += bytes;
  }
  const more = `${rest.length} more ${rest.length === 1 ? "folder" : "folders"}`;
  return [
    ...sorted.slice(0, limit).map(item),
    { id: more, ok: true, state, detail: tallyText(sum), data: sum },
  ];
}

const outsideItem = ({ path, files, bytes, newest, partial }: Outside): Item => {
  const changed = newest === null ? null : new Date(newest).toISOString();
  return {
    id: nameText(path),
    ok: true,
    state: "outside",
    detail: [
      `${path === "." ? "loose " : ""}${tallyText({ files, bytes })}`,
      ...(changed === null ? [] : [`newest change ${changed.slice(0, 10)}`]),
      ...(partial ? ["not all of it could be read"] : []),
    ].join(", "),
    data: { path, files, bytes, newest: changed, partial },
  };
};

function purgeItems({ folders, total, kept, failed }: Purged, state: string): Item[] {
  const { emptyFolders, ...sum } = total;
  return [
    ...largest([...folders.values()], state, (row) => ({
      id: nameText(row.path),
      ok: true,
      state,
      detail: tallyText(row),
      data: { ...row },
    })),
    {
      id: "total",
      ok: true,
      state,
      detail: `${tallyText(sum)}, ${emptyFolders} empty ${emptyFolders === 1 ? "folder" : "folders"}`,
      data: total,
    },
    {
      id: "rest",
      ok: true,
      state: "kept",
      detail: `${tallyText(kept.openTask)} of open tasks; ${tallyText(kept.recent)} changed in the last 3 days`,
      data: { openTask: kept.openTask, recent: kept.recent },
    },
    ...failed.slice(0, PURGE_ROWS).map(({ path, reason }) => ({
      id: nameText(path),
      ok: false,
      state: "failed",
      detail: reason,
      data: { path, reason },
    })),
    ...(failed.length > PURGE_ROWS
      ? [{ id: `${failed.length - PURGE_ROWS} more`, ok: false, state: "failed" }]
      : []),
  ];
}

export function drivePurgeCommand(deps: CommandDeps) {
  return cliCommand({
    summary: `Show what the daily purge would delete from ${TMP_DRIVE_DIR}/ and ${CREW_DRIVE_DIR}/ in your Drive, or delete it now`,
    description: `Lists files that have not changed for 3 days and whose path holds no open task's key, such as ${TMP_DRIVE_DIR}/BBP-12/. Captain deletes these once a day by itself; --delete does it now. Then lists what lies outside the two folders, which Captain never deletes. Only the Captain thread itself runs it.`,
    options: {
      delete: {
        type: "boolean",
        description: "Delete the listed files; without it nothing changes",
      },
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const { json, delete: remove } = input.options;
      if (ctx.threadId !== undefined) deps.store.requireAvailable(ctx.threadId);
      // Said here, since other commands offer the terminal with `--captain` as a way out.
      if (deps.registry.get(ctx.threadId ?? null) === null)
        refuseWith(
          "only a Captain itself purges its Drive, in its own thread",
          "ask the Captain to run it; the daily purge needs no one",
        );
      return runCaptainCommand(deps, "captain drive purge", ctx, {}, async ({ captain }) => {
        const { purged, driveDir, check } = await purgeDrive(deps, captain.threadId, {
          remove,
          signal: ctx.signal,
        });
        const outside = await listOutside(driveDir, check);
        return render(
          [
            ...purgeItems(purged, remove ? "deleted" : "would delete"),
            ...largest(outside, "outside", outsideItem, json ? Infinity : PURGE_ROWS),
          ],
          json,
        );
      });
    },
  });
}
