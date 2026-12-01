import { cliCommand } from "@get-bb/plugin-sdk";
import {
  attachmentImageSize,
  publishAttachmentChanged,
  readAttachmentContent,
  saveAttachmentFromBytes,
} from "../attachments";
import { attachmentDownloadUrl } from "../shared/attachments";
import { ULID_PATTERN, type AttachmentOwner } from "../shared/contract";
import { bytes, table } from "./format";
import {
  CliError,
  JSON_OPTION,
  KEY_POSITIONAL,
  MACHINE_OPTION,
  attachmentFileName,
  clientPath,
  groupCommand,
  guard,
  listTaskAttachments,
  readAttachmentSource,
  resolveClientMachine,
  resolveTask,
  writeClientFile,
  type CliDeps,
} from "./shared";

export function attachmentCommands({ bb, store, domain }: CliDeps) {
  return {
    attachment: groupCommand("attachment", "Add, download, list, or remove task attachments", [
      ["add", "Attach a file to a task or comment"],
      ["get", "Download an attachment to a path"],
      ["list", "List a task's attachments"],
      ["remove", "Remove an attachment"],
    ]),
    "attachment add": cliCommand({
      summary: "Attach a file to a task or comment",
      description:
        "File paths are read from the invoking machine: the thread's machine inside an agent thread. Outside a thread, pass --machine.",
      positionals: [
        {
          name: "key-or-comment-id",
          description: "Task key such as ABC-12, a task ULID, or a comment ULID",
          required: true,
        },
      ],
      options: {
        file: {
          type: "string",
          required: true,
          placeholder: "path",
          aliases: ["path", "attach"],
          description: "Source file to upload, at most 25 MB",
        },
        name: {
          type: "string",
          description: "Stored file name; defaults to the source basename",
        },
        machine: MACHINE_OPTION,
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const ownerAddress = input.positionals["key-or-comment-id"];
          const normalizedOwner = ownerAddress.trim().toUpperCase();
          const comment = ULID_PATTERN.test(normalizedOwner)
            ? store.tasks.getComment(normalizedOwner)
            : undefined;
          if (ULID_PATTERN.test(normalizedOwner) && !comment) {
            throw new CliError(`comment not found: ${ownerAddress}`, {
              code: "comment_not_found",
            });
          }
          const owner: AttachmentOwner = comment
            ? { kind: "comment", commentId: comment.id }
            : { kind: "task", taskId: (await resolveTask(domain, ownerAddress)).id };
          const machine = await resolveClientMachine(bb, domain, input.options.machine, ctx);
          const sourcePath = clientPath(machine, input.options.file);
          const content = await readAttachmentSource(bb, machine.hostId, sourcePath);
          const attachment = await saveAttachmentFromBytes(store.tasks, content, {
            owner,
            fileName: input.options.name ?? attachmentFileName(sourcePath),
          });
          publishAttachmentChanged(bb, store.tasks, attachment);
          return input.options.json
            ? JSON.stringify({
                attachment,
                url: attachmentDownloadUrl(
                  attachment.id,
                  attachmentImageSize(store.tasks, attachment.id),
                ),
              })
            : `Added attachment ${attachment.fileName}  ${attachment.id}`;
        });
      },
    }),
    "attachment get": cliCommand({
      summary: "Download an attachment to a path",
      description:
        "The file is written on the invoking machine: the thread's machine inside an agent thread. Outside a thread, pass --machine.",
      positionals: [
        {
          name: "attachment-id",
          description: "Attachment ULID from bb tasks attachment list",
          required: true,
        },
      ],
      options: {
        out: {
          type: "string",
          required: true,
          placeholder: "path",
          short: "o",
          aliases: ["output", "to"],
          description: "Destination path; missing parent directories are created",
        },
        machine: MACHINE_OPTION,
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const machine = await resolveClientMachine(bb, domain, input.options.machine, ctx);
          const outPath = clientPath(machine, input.options.out);
          const { attachment, content } = await readAttachmentContent(
            store.tasks,
            input.positionals["attachment-id"],
          );
          await writeClientFile(bb, machine.hostId, outPath, content);
          return input.options.json
            ? JSON.stringify({ attachment, out: outPath })
            : `Saved ${attachment.fileName}  ${outPath}`;
        });
      },
    }),
    "attachment list": cliCommand({
      summary: "List a task's attachments",
      positionals: [KEY_POSITIONAL],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { comments } = await domain.listComments({ taskId: task.id });
          const attachments = await listTaskAttachments(domain, task.id, comments);
          return input.options.json
            ? JSON.stringify({ task, attachments })
            : table(
                ["ID", "NAME", "TYPE", "SIZE"],
                attachments.map((attachment) => [
                  attachment.id,
                  attachment.fileName,
                  attachment.mime,
                  bytes(attachment.sizeBytes),
                ]),
                "No attachments.",
              );
        });
      },
    }),
    "attachment remove": cliCommand({
      summary: "Remove an attachment",
      positionals: [
        {
          name: "attachment-id",
          description: "Attachment ULID from bb tasks attachment list",
          required: true,
        },
      ],
      options: {
        "remove-references": {
          type: "boolean",
          description: "Also strip the attachment's links from the task description",
        },
        json: JSON_OPTION,
      },
      run(input) {
        return guard(async () => {
          const attachmentId = input.positionals["attachment-id"];
          const result = await domain.deleteAttachment({
            attachmentId: attachmentId.trim(),
            removeDescriptionReferences: input.options["remove-references"],
          });
          if (!result.ok) throw new CliError(result.error.message);
          if (!result.deleted) {
            throw new CliError(`attachment not found: ${attachmentId}`, {
              code: "attachment_not_found",
            });
          }
          return input.options.json
            ? JSON.stringify({
                deleted: true,
                attachment: result.attachment,
              })
            : `Removed attachment ${result.attachment.fileName}  ${result.attachment.id}`;
        });
      },
    }),
  };
}
