import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";

/**
 * The one machine this plugin is for. Google and bb both know it by this name, so
 * the threads that are looked at are always those of the machine that is stopped.
 */
export const MACHINE = "scott-dev-cloud";
const VM = [MACHINE, "--project=argus-unity-agents", "--zone=us-west1-c"];
/** Signed in as the user on the computer that runs bb's server. */
const PROGRAM = join(".local", "share", "native-cli", "bin", "gcloud");

const DESCRIBE_MS = 30_000;
/** Google answers once the machine is really on or off, which takes a minute or two. */
const CHANGE_MS = 5 * 60_000;
const MAX_MESSAGE = 300;

export class GcloudFailed extends Schema.TaggedError<GcloudFailed>()("GcloudFailed", {
  message: Schema.String,
}) {}

const unreadable = new GcloudFailed({ message: "Google Cloud’s answer can’t be read" });

export interface Vm {
  /** Google's own word, such as `RUNNING` or `TERMINATED`. */
  readonly status: string;
  readonly startedAt: number | null;
}

const Described = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    lastStartTimestamp: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

/** What gcloud says after `ERROR:`, without the name of the command and the heading of its list. */
function errorOf(stderr: string): string | null {
  const [, text] =
    /^ERROR: (?:\([\w.-]+\) )?(?:Could not fetch resource:\s+- )?([\s\S]+)/m.exec(stderr) ?? [];
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? line.slice(0, MAX_MESSAGE) : null;
}

const run = (action: string, timeout: number, options: readonly string[] = []) =>
  Effect.callback<string, GcloudFailed>((resume) => {
    const child = execFile(
      join(homedir(), PROGRAM),
      ["compute", "instances", action, ...VM, "--quiet", ...options],
      { timeout },
      (error, stdout, stderr) => {
        const message =
          error?.code === "ENOENT"
            ? `gcloud isn’t installed in ~/${PROGRAM} on bb’s server`
            : error?.killed
              ? `Google Cloud didn’t answer in ${timeout / 1000} seconds`
              : (errorOf(stderr) ?? `gcloud ended with ${error?.code ?? error?.signal}`);
        resume(error ? Effect.fail(new GcloudFailed({ message })) : Effect.succeed(stdout));
      },
    );
    return Effect.sync(() => void child.kill());
  });

/** Google Cloud's side of the machine. */
export class Gcloud extends Context.Service<
  Gcloud,
  {
    readonly describe: Effect.Effect<Vm, GcloudFailed>;
    /** Done once the machine is on. bb's own program on it needs a little longer. */
    readonly start: Effect.Effect<void, GcloudFailed>;
    /** Done once the machine is off. */
    readonly stop: Effect.Effect<void, GcloudFailed>;
  }
>()("dev-cloud/server/Gcloud") {
  static readonly layer = Layer.succeed(Gcloud, {
    describe: run("describe", DESCRIBE_MS, ["--format=json(status,lastStartTimestamp)"]).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Described)),
      Effect.map(({ status, lastStartTimestamp }) => ({
        status,
        startedAt: lastStartTimestamp ? Date.parse(lastStartTimestamp) : null,
      })),
      // Without its start, a machine that runs could be shut down right after it.
      Effect.filterOrFail(
        ({ status, startedAt }) =>
          startedAt === null ? status !== "RUNNING" : Number.isFinite(startedAt),
        () => unreadable,
      ),
      Effect.catchTag("SchemaError", () => Effect.fail(unreadable)),
    ),
    start: run("start", CHANGE_MS).pipe(Effect.asVoid),
    stop: run("stop", CHANGE_MS).pipe(Effect.asVoid),
  });
}
