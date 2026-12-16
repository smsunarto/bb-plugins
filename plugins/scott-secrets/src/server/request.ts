import {
  experimental_normalizeHostPath,
  experimental_resolveHostPath,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { assertReconcilable, reconcileDotenv } from "../shared/dotenv.ts";
import {
  SECRET_REQUEST_RENDERER,
  secretRequestResponseSchema,
  variableNameSchema,
} from "../shared/schema.ts";
import { clamp, cliError, threadHostSchema, type ServerContext } from "./shared.ts";

/** `bb secret request` and the `request` RPC, matching bb's builtin Secrets plugin. */

const PENDING_LABEL_MAX = 80;
const SUBMITTED_TITLE_MAX = 160;

const fileSnapshotSchema = z.object({
  content: z.string(),
  contentEncoding: z.enum(["utf8", "base64"]),
  sha256: z.string(),
});
const writeOutcomeSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("written") }),
  z.object({ outcome: z.literal("conflict"), currentSha256: z.string().nullable() }),
]);

const DESCRIBE_FLAGS = new Set(["--describe", "--description", "--describe-variable"]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export interface SecretRequest {
  names: string[];
  purpose: string | null;
  descriptions: Map<string, string>;
  writeEnv: string;
  /** Destination machine name or id from --host; the thread's host when absent. */
  host: string | undefined;
}

/** What a written request reports: never the values. */
export const secretRequestResultSchema = z.strictObject({
  path: z.string(),
  names: z.array(z.string()),
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
});
export type SecretRequestResult = z.infer<typeof secretRequestResultSchema>;

const hostListSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    status: z.string().optional(),
    lifecycle: z.object({ phase: z.string() }).optional(),
  }),
);

function parseName(name: string, label: string): string {
  const parsed = variableNameSchema.safeParse(name);
  if (!parsed.success) {
    cliError(
      `${label} must start with a letter or underscore and contain only letters, digits, and underscores.`,
      "invalid_variable_name",
    );
  }
  return parsed.data;
}

/** Fold the two-token `--describe NAME TEXT` form into `--describe=NAME=TEXT`. */
export function foldDescribePairs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    const name = argv[index + 1];
    const text = argv[index + 2];
    if (
      !DESCRIBE_FLAGS.has(flag) ||
      name === undefined ||
      text === undefined ||
      !IDENTIFIER.test(name) ||
      text.startsWith("--")
    ) {
      out.push(flag);
      continue;
    }
    out.push(`--describe=${name}=${text}`);
    index += 2;
  }
  return out;
}

function parseDescriptions(
  entries: readonly string[],
  names: readonly string[],
): Map<string, string> {
  const descriptions = new Map<string, string>();
  const hint = "Write --describe NAME 'text' or --describe NAME=text.";
  for (const entry of entries) {
    const split = entry.indexOf("=");
    if (split <= 0) cliError("--describe requires NAME and DESCRIPTION.", "invalid_describe", hint);
    const name = parseName(entry.slice(0, split).trim(), "--describe NAME");
    const text = entry.slice(split + 1).trim();
    if (text.length === 0)
      cliError("--describe requires NAME and DESCRIPTION.", "invalid_describe", hint);
    if (descriptions.has(name)) cliError(`Duplicate --describe for ${name}.`, "duplicate_describe");
    if (!names.includes(name)) {
      cliError(`--describe references unrequested variable ${name}.`, "unrequested_describe");
    }
    descriptions.set(name, text);
  }
  return descriptions;
}

export function parseRequest(input: {
  names: readonly string[];
  purpose: string | undefined;
  describe: readonly string[];
  writeEnv: string;
  host?: string | undefined;
}): SecretRequest {
  const names = input.names.map((name) => parseName(name, "Variable name"));
  if (new Set(names).size !== names.length) {
    cliError("Variable names must be unique.", "duplicate_variable_name");
  }
  const purpose = input.purpose?.trim();
  if (purpose !== undefined && purpose.length === 0) {
    cliError(
      "--purpose requires a non-empty description.",
      "invalid_purpose",
      "Write --purpose 'why these credentials are needed'.",
    );
  }
  const writeEnv = input.writeEnv.trim();
  if (writeEnv.length === 0) cliError("--write-env requires a path.", "invalid_write_env");
  const host = input.host?.trim();
  if (host !== undefined && host.length === 0) {
    cliError("--host requires a machine name or id.", "invalid_host");
  }
  return {
    names,
    purpose: purpose ?? null,
    descriptions: parseDescriptions(input.describe, names),
    writeEnv,
    host,
  };
}

function httpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("status" in error)) return null;
  return typeof error.status === "number" ? error.status : null;
}

async function readSnapshot(
  ctx: ServerContext,
  target: { hostId: string; path: string },
): Promise<{ content: string; sha256: string | null }> {
  try {
    const file = fileSnapshotSchema.parse(await ctx.bb.sdk.files.read(target));
    if (file.contentEncoding !== "utf8") throw new Error("Dotenv file is not valid UTF-8 text.");
    return { content: file.content, sha256: file.sha256 };
  } catch (error) {
    if (httpStatus(error) === 404) return { content: "", sha256: null };
    throw error;
  }
}

interface RequestTarget {
  threadId: string;
  hostId: string;
  /** Set only when --host picked the machine, so the form names it and its id. */
  machine: { id: string; name: string } | undefined;
  path: string;
}

type Machine = z.infer<typeof hostListSchema>[number];

/**
 * bb's own machine lookup (`resolveMachineId` in bb's CLI): an exact id first, then a name
 * only when exactly one machine has it. A display name never shadows another machine's id.
 */
function resolveMachine(machines: readonly Machine[], target: string): Machine {
  const byId = machines.find((machine) => machine.id === target);
  if (byId) return byId;
  const byName = machines.filter((machine) => machine.name === target);
  if (byName.length === 1 && byName[0]) return byName[0];
  if (byName.length > 1) {
    cliError(
      `Machine name '${target}' is ambiguous. Matches: ${byName.map((machine) => machine.id).join(", ")}. Pass the machine id.`,
      "ambiguous_host",
    );
  }
  cliError(`Unknown machine: ${target}.`, "unknown_host");
}

/**
 * The machine --host names, refused unless it can take the write: a thread with a host may
 * name only that host, and the machine must be connected and past creation.
 */
async function pickMachine(
  ctx: ServerContext,
  target: string,
  threadHost: { id: string; name?: string | null | undefined } | null,
): Promise<Machine> {
  // Like bb's resolver, include machines still being created, so a name a pending machine
  // shares is ambiguous rather than silently meaning the one already connected.
  const machines = hostListSchema.parse(await ctx.bb.sdk.hosts.list({ includeCreating: true }));
  const machine = resolveMachine(machines, target);
  if (threadHost && machine.id !== threadHost.id) {
    const own = threadHost.name ? `${threadHost.name} (${threadHost.id})` : threadHost.id;
    cliError(
      `This thread runs on ${own}; --host may name only that machine, not ${machine.name} (${machine.id}). Only a thread without a host can write to another machine.`,
      "host_mismatch",
    );
  }
  const phase = machine.lifecycle?.phase ?? "active";
  const state = phase === "active" && machine.status === "disconnected" ? "disconnected" : phase;
  if (state !== "active") {
    cliError(
      `Machine ${machine.name} (${machine.id}) is ${state}; it can take secrets once it is connected.`,
      "machine_unavailable",
    );
  }
  return machine;
}

/**
 * The machine and file a request writes to: the thread's host and working directory by
 * default. A thread without a host (a bb harness thread) must name the machine with --host
 * and an absolute path; bb never picks one for it. A thread with a host may name only that
 * host, so a request can never write somewhere other than where its thread runs.
 * Everything here runs before any file is read.
 */
async function requestTarget(
  ctx: ServerContext,
  request: SecretRequest,
  context: Pick<PluginCliContext, "threadId" | "cwd">,
): Promise<RequestTarget> {
  if (!context.threadId) cliError("bb secret request must run from a bb thread.", "missing_thread");
  const absolute = experimental_normalizeHostPath(request.writeEnv) !== null;
  const { host: threadHost } = threadHostSchema.parse(
    await ctx.bb.sdk.threads.get({ threadId: context.threadId, include: "host" }),
  );
  if (!threadHost?.id) {
    if (!request.host) {
      cliError(
        "This thread has no machine; pass --host <machine> and an absolute --write-env <path>.",
        "missing_host",
      );
    }
    if (!absolute) {
      cliError(
        "A thread without a host requires an absolute --write-env path.",
        "invalid_write_env",
      );
    }
  } else if (!absolute && !context.cwd) {
    cliError("bb secret request requires the invoking working directory.", "missing_cwd");
  }
  const machine = request.host
    ? await pickMachine(ctx, request.host, threadHost?.id ? threadHost : null)
    : undefined;
  const hostId = machine?.id ?? threadHost?.id;
  if (!hostId) cliError("No destination machine was selected.", "missing_host");
  const path = experimental_resolveHostPath({
    rootPath: context.cwd ?? "",
    path: request.writeEnv,
  });
  if (path === null) cliError("Invalid host path for --write-env.", "invalid_write_env");
  return { threadId: context.threadId, hostId, machine, path };
}

export async function runRequest(
  ctx: ServerContext,
  request: SecretRequest,
  context: Pick<PluginCliContext, "threadId" | "cwd" | "signal">,
): Promise<SecretRequestResult> {
  const target = await requestTarget(ctx, request, context);
  const { path } = target;
  const file = { hostId: target.hostId, path };
  let snapshot = await readSnapshot(ctx, file);
  assertReconcilable(snapshot.content, request.names);

  const label = request.names.join(", ");
  // The host's compact title wraps long variable names above the form. Each
  // field below still names its variable, including when the title is a count.
  const title =
    label.length <= 12
      ? `Secrets for ${label}`
      : request.names.length === 1
        ? "Secret requested"
        : `${request.names.length} secrets requested`;
  const answer = await ctx.bb.ui.requestInput(
    {
      threadId: target.threadId,
      rendererId: SECRET_REQUEST_RENDERER,
      title,
      payload: {
        purpose: request.purpose,
        destination: {
          kind: "dotenv",
          path,
          ...(target.machine === undefined
            ? {}
            : { machine: target.machine.name, machineId: target.machine.id }),
        },
        fields: request.names.map((name) => ({
          name,
          description: request.descriptions.get(name) ?? null,
        })),
      },
      presentation: {
        label: {
          pending: clamp(`Requesting ${label}`, PENDING_LABEL_MAX),
          completed: clamp(`Requested ${label}`, PENDING_LABEL_MAX),
        },
      },
      // Names only: the submitted values never reach the transcript.
      describeSubmission: (value) => {
        const parsed = secretRequestResponseSchema.safeParse(value);
        const names = parsed.success ? Object.keys(parsed.data.values).sort() : [];
        return {
          title: clamp(`Provided ${names.join(", ")}`, SUBMITTED_TITLE_MAX),
          detail: [path, ...names.map((name) => `- ${name}`)].join("\n"),
        };
      },
    },
    { signal: context.signal },
  );
  if (answer.outcome === "cancelled") {
    cliError(`Secret request cancelled (${answer.reason}).`, "secret_request_cancelled");
  }
  const { values } = secretRequestResponseSchema.parse(answer.value);
  if (Object.keys(values).sort().join("\0") !== [...request.names].sort().join("\0")) {
    cliError(
      "Secret response did not contain exactly the requested variables.",
      "unexpected_secret_response",
    );
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const next = reconcileDotenv(snapshot.content, values);
    const written = writeOutcomeSchema.parse(
      await ctx.bb.sdk.files.write({
        ...file,
        content: next.content,
        contentEncoding: "utf8",
        createParents: true,
        expectedSha256: snapshot.sha256,
        mode: 0o600,
      }),
    );
    if (written.outcome === "written") {
      return {
        path,
        names: request.names,
        added: next.added,
        updated: next.updated,
        unchanged: next.unchanged,
      };
    }
    if (attempt === 1) {
      cliError(
        "Dotenv file changed twice while secrets were being written; no write was applied.",
        "dotenv_write_conflict",
      );
    }
    snapshot = await readSnapshot(ctx, file);
    assertReconcilable(snapshot.content, request.names);
  }
  cliError("Unreachable dotenv write state.", "unreachable_write_state");
}
