import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  cliCommand,
  PluginCliError,
  type PluginCliCommand,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { catalogChange, type FileTarget } from "../../contract/catalog.ts";
import { MAX_FILE_BYTES } from "../../core/edit-rules.ts";
import { Catalog } from "../catalog.ts";
import { attempt, messageOf, PluginApi, within } from "../plugin-api.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";
import { MirrorSync } from "../sync/mirror-sync.ts";
import { Targets } from "../targets.ts";

type TextOptions = {
  file?: string | undefined;
  content?: string | undefined;
  host?: string | undefined;
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const asJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const fail = (message: string, details: { code: string; hint?: string }) =>
  Effect.fail(new PluginCliError(message, details));

const json = { type: "boolean", description: "Print the result as JSON" } as const;
const expect = {
  type: "string",
  required: true,
  placeholder: "sha256",
  description: "The sha256 that `show` printed, so a change made since then is not overwritten",
} as const;
const newTextOptions = {
  file: {
    type: "string",
    placeholder: "path",
    description: "Read the whole new text from this file, stored exactly as it is",
  },
  content: {
    type: "string",
    placeholder: "text",
    description: "The whole new text, instead of --file",
  },
  host: {
    type: "string",
    placeholder: "host-id",
    description: "Host that has --file (outside a bb thread; threads always use their own host)",
  },
} as const;

/** Confines a thread's `--file` to its workspace or its machine's editable instructions folder. */
const trustedRoot = Effect.fnUntraced(function* (
  file: string,
  hostId: string,
  workspace: string | undefined,
) {
  const sync = yield* MirrorSync;
  const editable = yield* Effect.orElseSucceed(sync.editablePath(hostId), () => null);
  const root = [workspace, editable?.path]
    .filter((path) => path !== undefined)
    .map((path) => posix.resolve(path))
    .find((path) => file === path || file.startsWith(path.endsWith("/") ? path : `${path}/`));
  return (
    root ??
    (yield* fail(`${file} is outside this thread's workspace and editable instructions folder`, {
      code: "forbidden_path",
    }))
  );
});

const readFrom = Effect.fnUntraced(function* (hostId: string, file: string, rootPath: string) {
  const bb = yield* PluginApi;
  const read = yield* attempt((signal) =>
    bb.sdk.files.read({ hostId, path: file, rootPath, signal }),
  ).pipe(
    within("15 seconds", `Reading ${file}`),
    Effect.catchIf(
      (error) => /ENOENT|Path does not exist|not found/i.test(messageOf(error)),
      () => fail(`${file} does not exist on host ${hostId}`, { code: "no_file" }),
    ),
  );
  if (read.contentEncoding !== "utf8")
    return yield* fail(`${file} is not a UTF-8 text file`, { code: "not_text" });
  if (read.sizeBytes > MAX_FILE_BYTES)
    return yield* fail(`${file} exceeds the ${MAX_FILE_BYTES}-byte editor limit`, {
      code: "too_large",
    });
  return read.content;
});

/** The text `--content` gives, or the file `--file` names on the caller's machine. */
const newText = Effect.fnUntraced(function* (
  options: TextOptions,
  { cwd, threadId }: PluginCliContext,
) {
  if ((options.file === undefined) === (options.content === undefined))
    return yield* fail("Pass the new text with exactly one of --file or --content", {
      code: "invalid",
    });
  if (options.content !== undefined) return options.content;
  const file = posix.resolve(cwd ?? "/", options.file ?? "");
  const caller = yield* (yield* Targets).callerEnvironment(threadId);
  if (threadId && options.host && options.host !== caller?.hostId)
    return yield* fail("Cannot override --host to another host from inside a bb thread", {
      code: "forbidden_host",
    });
  const hostId = caller?.hostId ?? options.host;
  if (!hostId) return yield* fail("--file needs --host outside a bb thread", { code: "no_host" });
  const rootPath = threadId ? yield* trustedRoot(file, hostId, caller?.path) : posix.dirname(file);
  return yield* readFrom(hostId, file, rootPath);
});

const findSkill = Effect.fnUntraced(function* (name: string) {
  const store = yield* SourceStore;
  yield* store.reload;
  return (
    store.source.skill(name) ??
    (yield* fail(`No skill ${name} in the catalog`, {
      code: "unknown_skill",
      hint: "List skills with `bb agent-instructions catalog`",
    }))
  );
});

const findDoc = Effect.fnUntraced(function* (id: string) {
  const store = yield* SourceStore;
  yield* store.reload;
  return (
    store.source.docs().find((doc) => doc.id === id) ??
    (yield* fail(`No doc ${id} in the catalog`, {
      code: "unknown_doc",
      hint: "List doc ids with `bb agent-instructions catalog`",
    }))
  );
});

const read = Effect.fnUntraced(function* (target: FileTarget) {
  const file = yield* (yield* Catalog).catalogFile(target);
  const label = "doc" in target ? target.doc : `${target.skill}/${target.path}`;
  if (file.sha256 === null)
    return yield* fail(`${label} does not exist`, {
      code: "unknown_file",
      hint: "Create it with `skill write` and `--expect new`",
    });
  return { ...file, sha256: file.sha256 };
});

const textOf = (file: { content: string | null }, label: string) =>
  file.content === null
    ? fail(`${label} is not a text file`, {
        code: "not_text",
        hint: "Pass --json for its sha256",
      })
    : Effect.succeed(file.content);

/** Applies one edit, publishes it, and says how both went. */
const apply = Effect.fnUntraced(function* (
  input: unknown,
  label: string,
  asked: { json?: boolean | undefined },
) {
  const parsed = catalogChange.safeParse(input);
  if (!parsed.success)
    return yield* fail(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      { code: "invalid", hint: "--expect takes the 64-character sha256 that `show` printed" },
    );
  const result = yield* (yield* Catalog).changeCatalog(parsed.data);
  if (result.outcome === "conflict")
    return yield* fail(result.message, {
      code: "conflict",
      hint: "Run `show` again, merge your change, and pass its sha256 to --expect",
    });
  if (result.outcome === "invalid")
    return yield* fail(result.errors.join("\n"), { code: "invalid" });
  const { published } = result;
  const failed = !published.ok || published.problems.length > 0;
  const exitCode = failed ? 1 : 0;
  if (asked.json) return { exitCode, stdout: asJson(result) };
  const saved = [
    `saved as revision ${result.revision}`,
    ...(result.sha256 ? [`sha256 ${result.sha256}`] : []),
    ...(result.treeSha ? [`tree sha256 ${result.treeSha}`] : []),
  ];
  const lines = [
    `${label}: ${saved.join(", ")}`,
    ...result.warnings.map((w) => `warning: ${w}`),
    ...(published.ok ? published.warnings.map((w) => `publish warning: ${w}`) : []),
  ];
  if (!failed)
    return { exitCode, stdout: `${[...lines, "Published for new threads"].join("\n")}\n` };
  const problems = published.ok ? published.problems : [published.error];
  return {
    exitCode,
    stdout: `${lines.join("\n")}\n`,
    stderr:
      `Saved, but not published: ${problems.join("; ")}\n` +
      "New threads keep the previous version. Fix the problem, then run `bb agent-instructions publish`\n",
  };
});

const unchanged = (label: string, expected: string, asked: { json?: boolean | undefined }) => ({
  exitCode: 0,
  stdout: asked.json
    ? asJson({ outcome: "unchanged", sha256: expected })
    : `${label}: unchanged; nothing saved\n`,
});

/**
 * Reads and edits the catalog by command. Agents can also edit the files directly in the folder
 * `bb agent-instructions path` prints.
 */
export const editCommands = (run: Run): Record<string, PluginCliCommand> => ({
  "skill show": cliCommand({
    summary: "Print a global catalog skill's file; stderr has the sha256 to pass to --expect",
    positionals: [
      { name: "name", description: "Skill name", required: true },
      { name: "path", description: "File in the skill. Defaults to SKILL.md" },
    ],
    options: { json },
    run: ({ positionals: { name, path = "SKILL.md" }, options }) =>
      run(
        Effect.gen(function* () {
          const skill = yield* findSkill(name);
          const file = yield* read({ skill: skill.name, path });
          const files = skill.files.map((entry) => entry.path);
          if (options.json) {
            const body = { skill: skill.name, path, ...file, treeSha: skill.treeSha, files };
            return { exitCode: 0, stdout: asJson(body) };
          }
          const label = `${skill.name}/${path}`;
          return {
            exitCode: 0,
            stdout: yield* textOf(file, label),
            stderr:
              `${label}: sha256 ${file.sha256}\n` +
              `${skill.name}: tree sha256 ${skill.treeSha}; files ${files.join(", ")}\n`,
          };
        }),
      ),
  }),

  "skill create": cliCommand({
    summary:
      "Create a global cross-project skill (published to every BB thread/host; put repo- or project-specific skills in <repo>/.agents/skills/<name>/ instead)",
    positionals: [
      {
        name: "name",
        description: "Lowercase letters, digits and single hyphens",
        required: true,
      },
    ],
    options: {
      description: {
        type: "string",
        required: true,
        placeholder: "text",
        description:
          "What the cross-project skill does and when to use it (use <repo>/.agents/skills/ instead if tied to one repo)",
      },
      json,
    },
    run: ({ positionals: { name }, options }) =>
      run(
        apply(
          { op: "createSkill", name, description: options.description },
          `${name.trim()}/SKILL.md`,
          options,
        ),
      ),
  }),

  "skill write": cliCommand({
    summary:
      "Replace or create one file of a global cross-project catalog skill (not for repo-specific skills under <repo>/.agents/skills/)",
    positionals: [
      { name: "name", description: "Skill name", required: true },
      { name: "path", description: "File in the skill, such as SKILL.md", required: true },
    ],
    options: {
      ...newTextOptions,
      expect: { ...expect, description: `${expect.description}; \`new\` creates the file` },
      json,
    },
    run: ({ positionals: { name, path }, options }, context) =>
      run(
        Effect.gen(function* () {
          const skill = (yield* findSkill(name)).name;
          const label = `${skill}/${path}`;
          const content = yield* newText(options, context);
          if (sha256(content) === options.expect) return unchanged(label, options.expect, options);
          const expectedSha256 = options.expect === "new" ? null : options.expect;
          return yield* apply(
            { op: "saveFile", skill, path, content, expectedSha256 },
            label,
            options,
          );
        }),
      ),
  }),

  "skill delete": cliCommand({
    summary: "Delete a file of a global catalog skill, or the whole skill when no path is given",
    positionals: [
      { name: "name", description: "Skill name", required: true },
      { name: "path", description: "File to delete. Omit it to delete the skill" },
    ],
    options: {
      expect: {
        ...expect,
        description: `${expect.description}: the file's sha256, or the skill's tree sha256`,
      },
      json,
    },
    run: ({ positionals: { name, path }, options }) =>
      run(
        Effect.flatMap(findSkill(name), ({ name: skill }) =>
          path === undefined
            ? apply(
                { op: "deleteSkill", name: skill, expectedTreeSha: options.expect },
                skill,
                options,
              )
            : apply(
                { op: "deleteFile", skill, path, expectedSha256: options.expect },
                `${skill}/${path}`,
                options,
              ),
        ),
      ),
  }),

  "doc show": cliCommand({
    summary: "Print a global instructions doc; stderr has the sha256 to pass to --expect",
    positionals: [{ name: "id", description: "Doc id from `catalog`", required: true }],
    options: { json },
    run: ({ positionals, options }) =>
      run(
        Effect.gen(function* () {
          const { id, name, enabled } = yield* findDoc(positionals.id);
          const file = yield* read({ doc: id });
          if (options.json) return { exitCode: 0, stdout: asJson({ id, name, enabled, ...file }) };
          return {
            exitCode: 0,
            stdout: yield* textOf(file, id),
            stderr: `${id} (${name}): sha256 ${file.sha256}\n`,
          };
        }),
      ),
  }),

  "doc write": cliCommand({
    summary: "Replace the text of a global instructions doc",
    positionals: [{ name: "id", description: "Doc id from `catalog`", required: true }],
    options: { ...newTextOptions, expect, json },
    run: ({ positionals, options }, context) =>
      run(
        Effect.gen(function* () {
          const { id } = yield* findDoc(positionals.id);
          const body = (yield* newText(options, context)).trim();
          const current = yield* read({ doc: id });
          if (current.sha256 === options.expect && current.content?.trim() === body)
            return unchanged(id, options.expect, options);
          return yield* apply(
            { op: "saveDoc", id, body, expectedSha256: options.expect },
            id,
            options,
          );
        }),
      ),
  }),

  "doc delete": cliCommand({
    summary: "Delete a global instructions doc; it can be restored from Recently deleted",
    positionals: [{ name: "id", description: "Doc id from `catalog`", required: true }],
    options: { expect, json },
    run: ({ positionals, options }) =>
      run(
        Effect.flatMap(findDoc(positionals.id), ({ id }) =>
          apply({ op: "deleteDoc", id, expectedSha256: options.expect }, id, options),
        ),
      ),
  }),
});
