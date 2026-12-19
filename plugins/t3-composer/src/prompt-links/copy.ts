import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_showErrorToast as showErrorToast,
  type PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { nanoid } from "nanoid";
import { currentPlaces } from "../machine-picker/machine-data";
import { emitPromptLinkNotice } from "./events";
import { buildPromptLinkUrl, extractPrFromText, normalizeRepoSlug } from "./url";

export interface CopyPromptLinkOptions {
  includeContext: boolean;
}

async function resolveProjectRepo(ctx: PluginCommandContext): Promise<string | null> {
  const projectId = ctx.composer?.selection?.projectId ?? ctx.projectId;
  if (!projectId) return null;

  const cached = currentPlaces().projects?.find((project) => project.id === projectId);
  if (cached) {
    if (cached.kind === "personal") return null;
    return (cached.gitRemoteUrl && normalizeRepoSlug(cached.gitRemoteUrl)) || cached.name || null;
  }

  try {
    const project = await ctx.sdk.projects.get({
      projectId,
      signal: AbortSignal.timeout(5_000),
    });
    if (project.kind === "personal") return null;
    return (
      (project.gitRemoteUrl && normalizeRepoSlug(project.gitRemoteUrl)) || project.name || null
    );
  } catch {
    return null;
  }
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

  if (includeContext) {
    provider = composer.selection?.providerId ?? null;
    model = composer.selection?.model ?? null;
    repo = await resolveProjectRepo(ctx);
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

  const messages: string[] = [];
  if (truncated) {
    messages.push("Prompt exceeded 8,000 characters and was truncated in the link.");
  }

  emitPromptLinkNotice({
    id: nanoid(),
    variant: truncated ? "warning" : "success",
    title: includeContext ? "Prompt link with repo and model copied" : "Prompt link copied",
    messages,
    autoDismissMs: truncated ? 6_000 : 3_000,
  });

  return true;
}
