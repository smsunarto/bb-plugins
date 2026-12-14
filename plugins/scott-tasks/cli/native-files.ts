import { createHash } from "node:crypto";
import { cliCommand } from "@get-bb/plugin-sdk";
import {
  attachmentFileName,
  clientPath,
  CliError,
  JSON_OPTION,
  MACHINE_OPTION,
  readAttachmentSource,
  writeClientFile,
} from "./shared";
import { message, uuid, type Session, type runner } from "./native-session";

const maxBytes = 10 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function asset(url: string) {
  const u = new URL(url);
  if (u.origin !== "https://uploads.linear.app" || u.username || u.password)
    throw new CliError("Expected https://uploads.linear.app asset URL");
  return url;
}
async function owner(s: Session, address: string, comment?: string) {
  const id = uuid.safeParse(address).data;
  const found =
    comment !== undefined || id ? await s.entity("dataComment", uuid.parse(comment ?? id)) : null;
  if (comment !== undefined && !found) throw new CliError("Comment not found");
  if (!found) return s.issue(address);
  const { scope, row } = found;
  if (row.issueId !== row.issue.id) throw new CliError("Invalid comment owner");
  if (comment !== undefined && (await s.issue(address, scope)).taskId !== row.issueId)
    throw new CliError("Comment belongs to another issue");
  return { scope, taskId: row.issueId, commentId: row.id };
}
async function file(s: Session, address: string) {
  const found = await s.entity("dataAttachment", uuid.parse(address));
  if (!found || found.row.metadata.bbKind === "thread")
    throw new CliError("File attachment not found");
  return found;
}
export const target = [
  { name: "target", description: "TEAM-n or issue UUID", required: true },
] as const;
const attachment = [{ name: "id", description: "Attachment UUID", required: true }] as const;
const common = { machine: MACHINE_OPTION, json: JSON_OPTION };
export function files(run: ReturnType<typeof runner>) {
  return {
    "attachment add": cliCommand({
      summary: "Link a file to an issue or comment",
      positionals: [{ ...target[0], description: "TEAM-n, issue UUID or comment UUID" }],
      options: {
        ...common,
        file: { type: "string", description: "Source path (10 MiB maximum)" },
        name: { type: "string", description: "File name" },
        comment: { type: "string", description: "Comment UUID" },
        "asset-url": { type: "string", description: "Retry a previous upload" },
      },
      constraints: [{ kind: "exactly-one", options: ["file", "asset-url"] }],
      run({ options: o, positionals: p }, ctx) {
        return run(ctx, o.json, async (s) => {
          const t = await owner(s, p.target, o.comment);
          const { scope, taskId: issueId } = t;
          let bytes: Buffer, url: string, title: string;
          if (o["asset-url"] !== undefined) {
            url = asset(o["asset-url"]);
            title = o.name ?? attachmentFileName(new URL(url).pathname);
            bytes = Buffer.from(
              await s.d.call("dataDownload", { ...scope, assetUrl: url }),
              "base64",
            );
          } else {
            const machine = await s.machine(o.machine);
            const path = clientPath(machine, o.file!);
            bytes = await readAttachmentSource(s.d.bb, machine.hostId, path);
            if (bytes.length > maxBytes) throw new CliError("File exceeds 10 MiB");
            title = o.name ?? attachmentFileName(path);
            url = asset(
              await s.d.call("dataUpload", {
                ...scope,
                filename: title,
                contentType: "application/octet-stream",
                base64: bytes.toString("base64"),
              }),
            );
          }
          try {
            const metadata = {
              size: bytes.length,
              sha256: digest(bytes),
              ...("commentId" in t ? { bbCommentId: t.commentId } : {}),
            };
            const attachment = await s.d.call("dataAttachmentUpsert", {
              ...scope,
              issueId,
              title,
              url,
              metadata,
            });
            s.cache.bind(scope).b.change([issueId]);
            return { attachment };
          } catch (e) {
            throw new CliError(`${message(e)}. assetUrl: ${url} Retry with --asset-url ${url}`);
          }
        });
      },
    }),
    "attachment get": cliCommand({
      summary: "Download and verify an attachment",
      positionals: attachment,
      options: {
        ...common,
        out: { type: "string", required: true, description: "Client destination path" },
      },
      run({ options: o, positionals: p }, ctx) {
        return run(ctx, o.json, async (s) => {
          const { row, scope } = await file(s, p.id);
          const bytes = Buffer.from(
            await s.d.call("dataDownload", { ...scope, assetUrl: asset(row.url) }),
            "base64",
          );
          const { size, sha256 } = row.metadata;
          if (size !== undefined && bytes.length !== size)
            throw new CliError("Attachment size mismatch");
          if (sha256 !== undefined && digest(bytes) !== sha256)
            throw new CliError("Attachment sha256 mismatch");
          const machine = await s.machine(o.machine);
          const out = clientPath(machine, o.out);
          await writeClientFile(s.d.bb, machine.hostId, out, bytes);
          return { attachment: row, out };
        });
      },
    }),
    "attachment remove": cliCommand({
      summary: "Unlink an attachment from Linear",
      positionals: attachment,
      options: { json: JSON_OPTION },
      run({ options, positionals }, ctx) {
        return run(ctx, options.json, async (s) => {
          const { row, scope } = await file(s, positionals.id);
          await s.d.call("dataAttachmentDelete", {
            ...scope,
            issueId: row.issue.id,
            id: row.id,
            url: row.url,
          });
          s.cache.bind(scope).b.change([row.issue.id]);
          return { deleted: true, attachment: row };
        });
      },
    }),
  };
}
