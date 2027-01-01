import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import type {
  FanoutTargetInput,
  StartThreadsRequest,
  StartThreadsResult,
  StartThreadsResultItem,
} from "../contract/new-thread";
import { Bb } from "./bb";

type SpawnEnvironment = NewThreadRequest["environment"];

/** bb would not start the thread. `cause` is bb's own error, which is what the composer shows. */
export class ThreadNotStarted extends Schema.TaggedError<ThreadNotStarted>()("ThreadNotStarted", {
  cause: Schema.Defect(),
}) {
  override get message() {
    const text = Predicate.isError(this.cause) ? this.cause.message : this.cause;
    return Predicate.isString(text) && text.trim() ? text : "Failed to start thread.";
  }
}

/** The branch a worktree of the same checkout starts from. */
function baseBranch(
  environment: SpawnEnvironment,
): { kind: "default" } | { kind: "named"; name: string } {
  const named = (name: unknown) =>
    Predicate.isString(name) && name.trim().length > 0 ? { kind: "named" as const, name } : null;
  if (environment.type === "host" && environment.workspace.type === "unmanaged") {
    const branch = environment.workspace.branch;
    if (branch?.kind === "existing") return named(branch.name) ?? { kind: "default" };
    if (branch?.kind === "new") return named(branch.baseBranch) ?? { kind: "default" };
  }
  if (environment.type === "provider" && Predicate.isObject(environment.inputs)) {
    const { baseBranch, branch } = environment.inputs;
    const picked = named(Predicate.isString(baseBranch) ? baseBranch : branch);
    if (picked) return { ...picked, name: picked.name.trim() };
  }
  return { kind: "default" };
}

function isIsolated(environment: SpawnEnvironment): boolean {
  if (environment.type === "host")
    return (
      environment.workspace.type === "managed-worktree" || environment.workspace.type === "personal"
    );
  // Only `project-checkout` shares the live checkout directory across parallel runs.
  return (
    environment.type === "provider" && environment.environmentProviderId !== "project-checkout"
  );
}

function pickedHostId(environment: SpawnEnvironment): string | undefined {
  if (environment.type === "host") return environment.hostId;
  if (environment.type === "provider" && environment.machine?.type === "existing")
    return environment.machine.hostId;
  return undefined;
}

/** The composer's request for one of the models it was sent to. */
function requestFor(
  request: NewThreadRequest,
  environment: SpawnEnvironment,
  target: FanoutTargetInput,
): NewThreadRequest {
  const sources = { ...request.executionInputSources };
  // Speed and session options belong to the provider they were picked for.
  const anotherProvider = target.providerId !== request.providerId;
  if (anotherProvider) delete sources.serviceTier;
  return {
    ...request,
    ...target,
    environment,
    ...(anotherProvider ? { serviceTier: undefined, sessionOptions: undefined } : {}),
    executionInputSources: {
      ...sources,
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
    },
  };
}

/** Starts the threads the composer sends, one or one per picked model. */
export class Threads extends Context.Service<
  Threads,
  {
    readonly start: (
      request: NewThreadRequest,
    ) => Effect.Effect<{ threadId: string }, ThreadNotStarted>;
    /** One result per target, in order. A target that fails leaves the others running. */
    readonly startMany: (input: StartThreadsRequest) => Effect.Effect<StartThreadsResult>;
  }
>()("t3-composer/server/Threads") {
  static readonly layer = Layer.effect(
    Threads,
    Effect.gen(function* () {
      const { sdk } = yield* Bb;

      const start = Effect.fnUntraced(function* (request: NewThreadRequest) {
        const thread = yield* Effect.tryPromise({
          // `async` also turns an error thrown before the call into a failure.
          try: async () =>
            sdk.threads.spawn({
              ...request,
              // workaround:t3-composer/popup-permission-mode begin
              // bb drops a mode without a source, then starts in "auto" if the project's saved
              // provider is another one. The composer showed this mode, so it is the one to use.
              executionInputSources: {
                ...request.executionInputSources,
                permissionMode: "explicit",
              },
              // workaround:t3-composer/popup-permission-mode end
              visibility: "visible",
            }),
          catch: (cause) => new ThreadNotStarted({ cause }),
        });
        return { threadId: thread.id };
      });

      /** What a read answers, or none when bb or the host cannot say. */
      const known = <A>(read: () => Promise<A>) =>
        Effect.option(Effect.tryPromise(async () => read()));

      /** Whether the project is a Git repository, and the host asked. `null` when nobody can tell. */
      const probeGit = Effect.fnUntraced(function* (projectId: string, picked: string | undefined) {
        const project = Option.getOrNull(yield* known(() => sdk.projects.get({ projectId })));
        const source = project?.sources.find((source) => source.isDefault) ?? project?.sources[0];
        const sourceHost = picked ?? source?.hostId;
        if (project?.kind === "personal") return { isGit: false, hostId: sourceHost };
        if (project && project.gitRemoteUrl !== null) return { isGit: true, hostId: sourceHost };

        const hostId =
          sourceHost ??
          Option.getOrNull(yield* known(() => sdk.system.config()))?.primaryHostId ??
          undefined;
        if (!hostId) return { isGit: null, hostId };
        const branches = yield* known(() => sdk.projects.branches({ projectId, hostId, limit: 1 }));
        const isGit = Option.map(
          branches,
          (found) =>
            found.defaultWorktreeBaseBranch !== null ||
            found.defaultBranch !== null ||
            found.branches.length > 0 ||
            found.checkout.kind !== "unknown",
        );
        return { isGit: Option.getOrNull(isGit), hostId };
      });

      /** Agents working in parallel on a Git project get a worktree each, so none overwrites another. */
      const environmentFor = Effect.fnUntraced(function* (
        request: NewThreadRequest,
        count: number,
      ) {
        const { environment } = request;
        if (count <= 1 || isIsolated(environment)) return environment;
        const { isGit, hostId } = yield* probeGit(request.projectId, pickedHostId(environment));
        // An unavailable host cannot confirm that a shared path is safe. Let the
        // owning host create a worktree or refuse the launch when it reconnects.
        if (isGit === false) return environment;
        const isolated: SpawnEnvironment = {
          type: "host",
          ...(hostId ? { hostId } : {}),
          workspace: { type: "managed-worktree", baseBranch: baseBranch(environment) },
        };
        return isolated;
      });

      const startMany = Effect.fnUntraced(function* ({ request, targets }: StartThreadsRequest) {
        const environment = yield* environmentFor(request, targets.length);
        const results = yield* Effect.forEach(
          targets,
          (target) => {
            const { model, providerId } = target;
            return start(requestFor(request, environment, target)).pipe(
              Effect.map(({ threadId }): StartThreadsResultItem => ({
                model,
                providerId,
                threadId,
              })),
              // Caught per target, or one refusal would interrupt the starts beside it.
              Effect.catch(({ message }) =>
                Effect.succeed<StartThreadsResultItem>({ model, providerId, error: message }),
              ),
            );
          },
          { concurrency: "unbounded" },
        );
        return { results };
      });

      return Threads.of({ start, startMany });
    }),
  );
}
