// Answers any project component's read for one thread, live: a text version
// keeps nothing.
import { Context, Effect, Layer } from "effect";
import type { ProjectRequest, ProjectResult } from "../../core/components/project/project";
import { ProjectChanges } from "./changes";
import { ProjectEnvironments } from "./environments";
import { ProjectPlugins } from "./plugins";
import { ProjectThreads } from "./thread-rows";

export class ProjectReader extends Context.Service<
  ProjectReader,
  { readonly read: (threadId: string, request: ProjectRequest) => Effect.Effect<ProjectResult> }
>()("genui/server/ProjectReader") {
  static readonly layer = Layer.effect(
    ProjectReader,
    Effect.gen(function* () {
      const { changes, commits } = yield* ProjectChanges;
      const { threads } = yield* ProjectThreads;
      const { environments } = yield* ProjectEnvironments;
      const { plugins } = yield* ProjectPlugins;
      return ProjectReader.of({
        read(threadId, request) {
          switch (request.kind) {
            case "changes":
              return changes(threadId, request.target, request.paths, null);
            case "commits":
              return commits(threadId, null);
            case "threads":
              return threads(threadId, request.ids);
            case "environments":
              return environments(threadId, true);
            case "plugins":
              return plugins(request.ids);
          }
        },
      });
    }),
  );
}
