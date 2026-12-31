import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_showErrorToast as showErrorToast,
  type PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { nanoid } from "nanoid";
import { currentPlaces } from "../machine-picker/machine-data";
import { emitPromptLinkNotice } from "./events";
import {
  buildPromptLinkUrl,
  extractPrFromText,
  normalizeRepoSlug,
} from "../../core/prompt-link-url";

export interface CopyPromptLinkOptions {
  includeContext: boolean;
}

/** What names the project in a link: null when nothing does. Rejects when it cannot be read. */
async function resolveProjectRepo(ctx: PluginCommandContext): Promise<string | null> {
  const projectId = ctx.composer?.selection?.projectId ?? ctx.projectId;
  if (!projectId) return null;

  const project =
    currentPlaces().projects?.find((candidate) => candidate.id === projectId) ??
    (await ctx.sdk.projects.get({ projectId, signal: AbortSignal.timeout(5_000) }));
  if (project.kind === "personal") return null;
  return (project.gitRemoteUrl && normalizeRepoSlug(project.gitRemoteUrl)) || project.name || null;
}

/** Says what the copied link holds, and what is missing from it. */
function emitCopiedNotice({
  repo,
  model,
  isProjectUnread,
  truncated,
}: {
  repo: string | null;
  model: string | null;
  isProjectUnread: boolean;
  truncated: boolean;
}) {
  const extras = [repo && "repo", model && "model"].filter(Boolean).join(" and ");
  const messages = [
    isProjectUnread && "Could not read the project.",
    truncated && "Prompt exceeded 8,000 characters and was truncated in the link.",
  ].filter((message) => message !== false);
  emitPromptLinkNotice({
    id: nanoid(),
    variant: messages.length > 0 ? "warning" : "success",
    title: isProjectUnread
      ? "Prompt link copied without the repo"
      : `Prompt link${extras && ` with ${extras}`} copied`,
    messages,
    autoDismissMs: messages.length > 0 ? 6_000 : 3_000,
  });
}

export async function copyPromptLink(
  ctx: PluginCommandContext,
  { includeContext }: CopyPromptLinkOptions,
): Promise<boolean> {
  const composer = ctx.composer;
  const prompt = composer?.draft.text ?? "";
  if (!composer || prompt.trim().length === 0) {
    showErrorToast({
      error: new Error("Type a prompt before copying a prompt link."),
      fallbackMessage: "Type a prompt before copying a prompt link",
    });
    return false;
  }

  let repo: string | null = null;
  let provider: string | null = null;
  let model: string | null = null;
  let pr: string | null = null;
  let isProjectUnread = false;

  if (includeContext) {
    provider = composer.selection?.providerId ?? null;
    model = composer.selection?.model ?? null;
    repo = await resolveProjectRepo(ctx).catch(() => {
      isProjectUnread = true;
      return null;
    });
    pr = extractPrFromText(prompt);
  }

  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "http://localhost";
  const { url, truncated } = buildPromptLinkUrl(origin, {
    prompt,
    repo,
    pr,
    provider,
    model,
  });

  const copied = await copyToClipboard({ text: url });
  if (!copied) {
    showErrorToast({
      error: new Error("Could not write the prompt link to the clipboard."),
      fallbackMessage: "Could not copy prompt link",
    });
    return false;
  }

  emitCopiedNotice({ repo, model, isProjectUnread, truncated });
  return true;
}
