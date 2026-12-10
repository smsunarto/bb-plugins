import { cliCommand } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { readCallerFile } from "../caller.ts";
import {
  CREW_DRIVE_DIR,
  DRIVE_FILE_MAX_BYTES,
  DrivePathError,
  inCrewDir,
  resolveDrivePath,
} from "../drive.ts";
import { driveTag } from "../../contract/rpc.ts";
import { Refusal, render } from "../output.ts";
import { driveSignature } from "../overview.ts";
import {
  CAPTAIN_JSON_OPTIONS,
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
    throw new Refusal([
      { reason: "the bb server's machine has no thread storage yet", fix: "bb host list" },
    ]);
  }
  const driveDir = join(root, captainId);
  try {
    return { file: resolveDrivePath(driveDir, path), driveDir };
  } catch (error) {
    if (!(error instanceof DrivePathError)) throw error;
    throw new Refusal([
      { reason: error.message, fix: `pass a path inside the Drive, such as ${example}` },
    ]);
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
    throw new Refusal([{ reason: `${path} is not in the Drive`, fix: fixes.missing }]);
  }
  if (size > DRIVE_FILE_MAX_BYTES) {
    throw new Refusal([
      { reason: `${path} is over ${DRIVE_FILE_MAX_BYTES} bytes`, fix: fixes.oversized },
    ]);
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
            throw new Refusal([
              {
                reason: `crew write only under ${CREW_DRIVE_DIR}/ in the Drive, not ${path}`,
                fix: `write to ${CREW_DRIVE_DIR}/<file>, or report the change to your Captain`,
              },
            ]);
          }
          const source = input.options.file;
          const content =
            source === undefined
              ? (input.options.content ?? "")
              : await readCallerFile(deps.bb, ctx, source);
          const bytes = Buffer.byteLength(content);
          if (bytes > DRIVE_FILE_MAX_BYTES) {
            throw new Refusal([
              {
                reason: `content is over ${DRIVE_FILE_MAX_BYTES} bytes`,
                fix: "write a smaller file",
              },
            ]);
          }
          deps.drive.write(target, content);
          if (deps.registry.driveBaseline(captain.threadId) !== undefined) {
            deps.registry.setDriveBaseline(
              captain.threadId,
              await driveSignature(deps, captain.threadId),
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
