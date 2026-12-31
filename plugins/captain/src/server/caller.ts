import { readFile, stat } from "node:fs/promises";
import {
  experimental_resolveHostPath,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { errorMessage } from "../core/errors.ts";
import { DRIVE_FILE_MAX_BYTES } from "./drive.ts";
import { Refusal, refuseWith } from "./output.ts";
import type { Captain, Registry } from "./registry.ts";
import type { Store } from "./store.ts";

/**
 * Who a call acts for. The calling thread is request metadata the CLI reports,
 * not an authenticated identity, so these checks stop cooperative crew from
 * acting for their Captain by mistake, not a caller that drops its thread.
 */
export type Acting = { captain: Captain; crew: boolean; crewProjectId?: string | null };

type CallerDeps = {
  bb: Pick<BbPluginApi, "sdk">;
  registry: Registry;
  store: Pick<Store, "captain" | "crewRole" | "requireAvailable">;
};

/**
 * What a calling thread is to Captain: a live Captain, crew of a Captain
 * (live or archived), or neither. Crew are found by their bb parent, as
 * `configure` finds them, so a re-parented thread follows its new Captain.
 */
type ThreadRole =
  | { kind: "captain"; captain: Captain }
  | { kind: "crew"; captain: Captain; live: boolean; projectId: string | null }
  | { kind: "other" }
  | { kind: "unreadable"; message: string };

async function threadRole(deps: CallerDeps, threadId: string): Promise<ThreadRole> {
  const own = deps.registry.get(threadId);
  if (own !== null) return { kind: "captain", captain: own };
  let thread;
  try {
    thread = await deps.bb.sdk.threads.get({ threadId });
  } catch (error) {
    return { kind: "unreadable", message: (error as Error).message };
  }
  const parentId = thread.parentThreadId ?? null;
  const projectId = thread.projectId ?? null;
  if (parentId === null) return { kind: "other" };
  deps.store.requireAvailable(parentId);
  const live = deps.registry.get(parentId);
  if (live !== null) return { kind: "crew", captain: live, live: true, projectId };
  const archived = deps.store.captain(parentId);
  return archived === null
    ? { kind: "other" }
    : { kind: "crew", captain: archived, live: false, projectId };
}

/** A live Captain by thread id or name. */
function findCaptain(registry: Registry, address: string): Captain | null {
  return registry.get(address.trim()) ?? registry.byName(address);
}

function crewRefusal(threadId: string, captain: Captain, action: string): Refusal {
  return new Refusal([
    {
      reason: `${threadId} is crew of the ${captain.name} Captain; crew cannot ${action}`,
      fix: `report the need to the ${captain.name} Captain (${captain.threadId}); only it or the user can ${action}`,
    },
  ]);
}

/**
 * Refuse a call from a crew thread: a child of a Captain, or any thread ever
 * dispatched as crew, so released crew stay refused. The user's terminal, a
 * thread bb cannot read and every other thread pass.
 */
export async function refuseCrew(
  deps: CallerDeps,
  ctx: PluginCliContext,
  action: string,
): Promise<void> {
  const threadId = ctx.threadId;
  if (threadId === undefined) return;
  const recorded = deps.store.crewRole(threadId);
  const recordedCaptain = recorded === null ? null : deps.store.captain(recorded.captainId);
  if (recordedCaptain !== null) throw crewRefusal(threadId, recordedCaptain, action);
  const role = await threadRole(deps, threadId);
  if (role.kind === "crew") throw crewRefusal(threadId, role.captain, action);
}

/**
 * The Captain a command acts for. A call with no thread is the user's terminal
 * and names its Captain with `--captain`. A thread-bound call acts only for its
 * own Captain: a Captain thread for itself, and, with `crew`, a crew thread for
 * the live Captain it reports to. `--captain` may only name that same Captain;
 * every other thread is refused. `action` words the refusals, such as
 * "manage routines".
 */
export async function actingFor(
  deps: CallerDeps,
  ctx: PluginCliContext,
  options: { captain?: string; crew?: boolean; switching?: boolean; action?: string },
): Promise<Acting> {
  const action = options.action ?? "run this command";
  const threadId = ctx.threadId ?? null;
  if (threadId === null) {
    if (options.captain === undefined) {
      refuseWith(
        "not run from a bb thread",
        "run it in the Captain thread, or pass --captain <thread-id>",
      );
    }
    if (!options.switching) deps.store.requireAvailable(options.captain);
    const captain = findCaptain(deps.registry, options.captain);
    if (captain === null) {
      refuseWith(
        `no live Captain is ${JSON.stringify(options.captain)}`,
        "pass a Captain's thread id or name",
      );
    }
    return { captain, crew: false };
  }
  const role = await threadRole(deps, threadId);
  if (role.kind === "unreadable") {
    refuseWith(
      `could not read the calling thread ${threadId}: ${role.message}`,
      "run it from a bb thread bb knows, or from your terminal with --captain <thread-id>",
    );
  }
  if (role.kind === "other") {
    refuseWith(
      `${threadId} is not a Captain${options.crew === true ? " or one of its crew" : ""}`,
      "run it in the Captain thread, or from your terminal with --captain <thread-id>",
    );
  }
  const { captain } = role;
  if (role.kind === "crew" && (options.crew !== true || !role.live)) {
    throw crewRefusal(threadId, captain, action);
  }
  const target = options.captain === undefined ? null : findCaptain(deps.registry, options.captain);
  if (options.captain !== undefined && target?.threadId !== captain.threadId) {
    refuseWith(
      `${threadId} acts only for the ${captain.name} Captain, not ${JSON.stringify(options.captain)}`,
      target
        ? `Contact Captain ${target.name} with bb thread tell ${target.threadId} --mode steer --message "<handoff>"`
        : "drop --captain, or run it from your terminal",
    );
  }
  return role.kind === "crew"
    ? { captain, crew: true, crewProjectId: role.projectId }
    : { captain, crew: false };
}

/**
 * The machine a CLI call came from: the calling thread's host, else, for the
 * user's terminal, the server's. A thread with no environment is refused: its
 * files are on no machine Captain can name, and the server's disk is not it.
 */
async function callerHostId(bb: Pick<BbPluginApi, "sdk">, ctx: PluginCliContext): Promise<string> {
  if (ctx.threadId !== undefined) {
    const { environmentId } = await bb.sdk.threads.get({ threadId: ctx.threadId });
    if (!environmentId) {
      refuseWith(
        `${ctx.threadId} has no environment, so its files cannot be read`,
        "pass the text inline instead of a file",
      );
    }
    return (await bb.sdk.environments.get({ environmentId })).hostId;
  }
  const { primaryHostId } = await bb.sdk.system.config();
  if (primaryHostId === null) {
    refuseWith("the bb server has no local machine", "bb host list");
  }
  return primaryHostId;
}

const FILE_TOO_LARGE_RE = /HTTP 413|exceeds the \d+\s*MB limit/iu;

async function readLocalCallerFile(absolute: string, maxBytes: number): Promise<Buffer> {
  let buf: Buffer;
  try {
    if (Number.isFinite(maxBytes) && (await stat(absolute)).size > maxBytes) {
      refuseWith(`${absolute} is over ${maxBytes} bytes`, "pass a smaller file");
    }
    buf = await readFile(absolute);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuseWith(
      `could not read ${absolute}: ${errorMessage(error)}`,
      "check the path on the calling machine",
    );
  }
  if (buf.byteLength > maxBytes) {
    refuseWith(`${absolute} is over ${maxBytes} bytes`, "pass a smaller file");
  }
  return buf;
}
export async function readCallerFile(
  bb: Pick<BbPluginApi, "sdk">,
  ctx: PluginCliContext,
  path: string,
  maxBytes = DRIVE_FILE_MAX_BYTES,
) {
  const buf = await readCallerBytes(bb, ctx, path, maxBytes, true);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    refuseWith(path + " is not UTF-8 text", "pass a text file");
  }
}
export async function readCallerBytes(
  bb: Pick<BbPluginApi, "sdk">,
  ctx: PluginCliContext,
  path: string,
  maxBytes: number,
  textOnly = false,
) {
  // Resolved as the caller's machine reads paths, not the server's.
  const absolute = experimental_resolveHostPath({ rootPath: ctx.cwd ?? "", path });
  if (absolute === null) {
    refuseWith(
      `${JSON.stringify(path)} does not resolve to a path on the calling machine`,
      "pass an absolute path",
    );
  }
  const hostId = await callerHostId(bb, ctx);
  let file;
  try {
    file = await bb.sdk.files.read({ hostId, path: absolute });
  } catch (error) {
    const message = errorMessage(error);
    if (
      maxBytes > DRIVE_FILE_MAX_BYTES &&
      FILE_TOO_LARGE_RE.test(message) &&
      (await bb.sdk.system.config()).primaryHostId === hostId
    ) {
      return readLocalCallerFile(absolute, maxBytes);
    }
    refuseWith(`could not read ${absolute}: ${message}`, "check the path on the calling machine");
  }
  if (textOnly && file.contentEncoding !== "utf8") {
    refuseWith(`${absolute} is not UTF-8 text`, "pass a text file");
  }
  const bytes = Buffer.from(file.content, file.contentEncoding === "base64" ? "base64" : "utf8");
  if (bytes.length > maxBytes) {
    refuseWith(`${absolute} is over ${maxBytes} bytes`, "pass a smaller file");
  }
  return bytes;
}
