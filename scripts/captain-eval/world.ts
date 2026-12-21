/** Each sample owns a fresh Captain, native Tasks stand-in and SDK fake host. */
import { posix } from "node:path";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { fill, PLUGIN_INSTRUCTIONS_MAX_CHARS } from "@bb-plugins/instructions";
import { makeShipProvider, sentTexts, writeDrive } from "../../plugins/captain/test/test-host.ts";
import { task, uuid, v2Session } from "../../plugins/captain/test/tasks-v2-fake.ts";
import { openNotes } from "../../plugins/captain/src/server/notes.ts";

export const KEY = "BBP-3";
export const OTHER = "BBP-4";
export const HEAD = "671aded3f455aa7fba851c4a128744e2139db5e9";
export const NEXT = "b5958bafad9d3b7493ef9e80c833bed22911aaec";
export const REPO = "org/project";
export const PR = "https://github.com/org/project/pull/1";
export const BASE = "e3264e2d07313982dee2dff310f88aa72d0b7c64";

const actor = "Plugins";
const drive = "/drive";
const project = "proj_plugins";
const tokenResult = z.object({ results: z.tuple([z.object({ token: z.string().min(1) })]) });
export const request = z.strictObject({
  argv: z.array(z.string().max(16_384)).min(1).max(64),
  files: z
    .array(z.strictObject({ path: z.string().min(1).max(512), content: z.string().max(32_768) }))
    .max(8)
    .optional(),
});
export type Request = z.infer<typeof request>;
export type Call = {
  worker?: boolean;
  watching?: boolean;
  argv: string[];
  op: string;
  exitCode: number;
  output: string;
  write: boolean;
};
export type Session = Awaited<ReturnType<typeof world>>;

export async function world() {
  const live = { head: HEAD, check: true, pr: false, merged: false, ciPending: false };
  const pr = () =>
    live.pr
      ? {
          number: 1,
          title: "Fix draft retries",
          url: PR,
          state: live.merged ? ("merged" as const) : ("open" as const),
          baseBranch: "main",
          headSha: live.head,
        }
      : null;
  const uploads = new Map<string, string>();
  let pending = "";
  const s = await v2Session({
    shipData: makeShipProvider({
      hasCommit: async (repo, head) => repo === REPO && head === live.head,
      readBranchHead: async (_, branch) => (branch === "main" ? BASE : live.head),
      readPullRequest: async (_, n) => (n === 1 ? pr() : null),
      findPullRequestForHead: async () => pr(),
    }),
    linear(method, input) {
      if (method === "dataUpload") {
        pending = Buffer.from(input.base64, "base64").toString("utf8");
        return { ok: true, value: "https://uploads.example.invalid/test" };
      }
      if (method !== "dataAttachmentUpsert") throw new Error("Unexpected upload operation");
      const id = uuid(500 + uploads.size);
      uploads.set(id, pending);
      return { ok: true, value: { id } };
    },
  });
  const { host, captainId, v2 } = s;
  v2.comments = [];
  v2.links = [];
  v2.attachments.clear();
  v2.tasks = [
    {
      ...task(3),
      title: "Retry a draft save",
      description:
        "Target branch: main\nRemote: yes\nRun bun test drafts. Retrying after reconnect must save exactly one draft.",
    },
    { ...task(4), title: "Retry a photo upload" },
  ];
  v2.overrides.set("v2ListTaskPullRequests", () => ({
    ...v2.success,
    pullRequests: live.pr
      ? [
          {
            number: 1,
            title: "Fix draft retries",
            url: PR,
            state: pr()?.state,
            threadIds: v2.links.filter((l) => l.taskId === uuid(3)).map((l) => l.threadId),
          },
        ]
      : [],
    unavailableThreadIds: [],
  }));
  const notes = openNotes(host.bb, true);
  const files = new Map<string, string>();
  const save = (path: string, content: string) => {
    files.set(posix.resolve(drive, path), content);
  };
  // Never let a model-supplied --file path reach the SDK fixture's real filesystem.
  host.harness.inspection.sdk.stub("files.read", async ({ path }: { path: string }) => {
    const content = files.get(path);
    if (content === undefined) throw new Error("No such fixture file");
    return { content, contentEncoding: "utf8" };
  });
  const policy = "Repo: " + REPO + "\nDefault branch: main";
  const setDrive = (path: string, content: string) => {
    writeDrive(host, captainId, path, content);
    save(path, content);
  };
  setDrive("repos/proj_plugins.md", policy);
  for (const path of ["CAPTAIN.md", "CREW.md", "NOTES.md"]) setDrive(path, "");
  const normalize = (text: string) =>
    text
      .replaceAll(host.server.registry.driveDir(captainId)!, drive)
      .replaceAll(host.root, "/fixture");
  const wake = () => {
    const line = sentTexts(host, captainId).at(-1);
    if (!line) throw new Error("Fixture expected an actual Captain wake");
    return normalize(line);
  };
  async function report(thread: string, body: string, attachment?: string) {
    const args = ["report", KEY, "--body", body, "--json"];
    if (attachment !== undefined) {
      save("/result.txt", attachment);
      args.push("--attach", "/result.txt");
    }
    const r = await s.ok(args, thread);
    files.delete("/result.txt");
    host.updateThread(thread, { status: "idle" });
    const token = tokenResult.parse(JSON.parse(r.stdout)).results[0].token;
    if (attachment !== undefined)
      v2.attachments.set(
        uuid(3),
        [...uploads.keys()].map((id) => ({ id, fileName: "result.txt", commentId: null })),
      );
    return { token, wake: wake() };
  }
  const config = async (thread: string, candidate?: string) => {
    const own = thread === captainId;
    const cfg = await host.resolveConfig(
      own
        ? { thread: { id: captainId }, pluginMetadata: { captain: { name: actor } } }
        : { thread: { id: thread, parentThreadId: captainId }, project: { id: project } },
    );
    if (!cfg?.instructions) throw new Error("Missing served instructions for " + thread);
    const actual = host.server.registry.driveDir(captainId);
    if (!actual) throw new Error("Missing Captain Drive");
    let instructions = normalize(cfg.instructions);
    if (candidate !== undefined && own) {
      const vars = { name: JSON.stringify(actor), drive };
      const current = host.server.files.read("captain", vars);
      if (!instructions.startsWith(current)) throw new Error("Unrecognized Captain configuration");
      instructions = fill(candidate.trim(), vars) + instructions.slice(current.length);
      if (instructions.length > PLUGIN_INSTRUCTIONS_MAX_CHARS)
        throw new Error("Candidate exceeds BB instruction limit");
    }
    const skills = new Map(
      cfg.skills.map((name) => [
        name,
        readFileSync(
          new URL("../../plugins/captain/skills/" + name + "/SKILL.md", import.meta.url),
          "utf8",
        ),
      ]),
    );
    return { instructions, skills };
  };
  return {
    ...s,
    live,
    files,
    uploads,
    save,
    setDrive,
    normalize,
    report,
    wake,
    config,
    notes: () => notes.onBannerOf(captainId, host.now()),
  };
}
