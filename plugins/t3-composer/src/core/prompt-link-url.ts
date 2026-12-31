import {
  MAX_PROMPT_LINK_LENGTH,
  sanitizePromptLinkPayload,
  truncatePromptSafe,
  type SanitizedPromptLink,
} from "./prompt-link-sanitize";

export const PROMPT_LINK_HASH_PREFIX = "#bb-prompt";

export interface PromptLinkEncodeInput {
  prompt: string;
  repo?: string | null;
  pr?: string | null;
  provider?: string | null;
  model?: string | null;
}

export interface ParsedPromptLink extends SanitizedPromptLink {
  targetThreadId: string | null;
  /** Whether the link opens BB's new-thread page. */
  opensCompose: boolean;
}

const QUERY_KEYS = [
  "bb_prompt",
  "prompt",
  "repo",
  "bb_repo",
  "pr",
  "bb_pr",
  "provider",
  "bb_provider",
  "model",
  "bb_model",
] as const;

const THREAD_PATH_REGEX = /^\/(?:projects\/[^/]+\/)?threads\/([^/?#]+)/u;

export function threadIdFromPathname(pathname: string): string | null {
  const match = THREAD_PATH_REGEX.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/**
 * Encodes a prompt link using a hash fragment on the BB origin (`<origin>/#bb-prompt?prompt=...`)
 * so BB routing never triggers a 404 or strips unknown query parameters, and long prompts never
 * exceed server HTTP URI length limits.
 */
export function buildPromptLinkUrl(
  origin: string,
  input: PromptLinkEncodeInput,
): { url: string; truncated: boolean } {
  const { text: prompt, truncated } = truncatePromptSafe(input.prompt, MAX_PROMPT_LINK_LENGTH);
  const params = new URLSearchParams();
  params.set("prompt", prompt);
  if (input.repo?.trim()) params.set("repo", input.repo.trim());
  if (input.pr?.trim()) params.set("pr", input.pr.trim());
  if (input.provider?.trim()) params.set("provider", input.provider.trim());
  if (input.model?.trim()) params.set("model", input.model.trim());

  const cleanOrigin = origin.replace(/\/+$/u, "");
  return {
    url: `${cleanOrigin}/${PROMPT_LINK_HASH_PREFIX}?${params.toString()}`,
    truncated,
  };
}

function readParamsFromHash(hash: string): URLSearchParams | null {
  if (!hash.startsWith(PROMPT_LINK_HASH_PREFIX)) return null;
  const rest = hash.slice(PROMPT_LINK_HASH_PREFIX.length);
  if (rest.startsWith("?")) {
    return new URLSearchParams(rest.slice(1));
  }
  if (rest.startsWith("=")) {
    const params = new URLSearchParams();
    try {
      params.set("prompt", decodeURIComponent(rest.slice(1)));
    } catch {
      params.set("prompt", rest.slice(1));
    }
    return params;
  }
  if (rest.startsWith("&")) {
    return new URLSearchParams(rest.slice(1));
  }
  return null;
}

function firstParam(params: URLSearchParams, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = params.get(key);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Parses an incoming BB prompt link from either hash (`#bb-prompt?...` / `#bb-prompt=...`)
 * or query string (`?bb_prompt=...` / `?prompt=...`).
 */
export function parsePromptLinkUrl(href: string): ParsedPromptLink | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  const hashParams = readParamsFromHash(url.hash);
  const sourceParams = hashParams ?? url.searchParams;
  const rawPrompt = hashParams
    ? firstParam(sourceParams, ["prompt", "bb_prompt"])
    : firstParam(sourceParams, ["bb_prompt", "prompt"]);

  if (rawPrompt === null) return null;

  const sanitized = sanitizePromptLinkPayload({
    prompt: rawPrompt,
    repo: firstParam(sourceParams, ["repo", "bb_repo"]),
    pr: firstParam(sourceParams, ["pr", "bb_pr"]),
    provider: firstParam(sourceParams, ["provider", "bb_provider"]),
    model: firstParam(sourceParams, ["model", "bb_model"]),
  });

  if (sanitized.prompt.trim().length === 0 && sanitized.strippedCount === 0) {
    return null;
  }

  return {
    ...sanitized,
    targetThreadId: threadIdFromPathname(url.pathname),
    opensCompose: url.pathname === "/",
  };
}

/**
 * Removes prompt-link hash or query parameters from a URL while preserving the pathname,
 * unrelated query params, and unrelated hash fragments.
 */
export function stripPromptLinkFromUrl(href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }

  if (url.hash.startsWith(PROMPT_LINK_HASH_PREFIX)) {
    url.hash = "";
  } else if (url.searchParams.has("bb_prompt") || url.searchParams.has("prompt")) {
    for (const key of QUERY_KEYS) {
      url.searchParams.delete(key);
    }
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

/** Normalizes a git remote URL or `owner/repo` string into lowercase `owner/repo`. */
export function normalizeRepoSlug(input: string): string | null {
  const trimmed = input.trim().replace(/\/+$/u, "");
  if (!trimmed) return null;

  // SSH format: git@github.com:owner/repo(.git)
  const sshMatch = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?$/u.exec(trimmed);
  if (sshMatch?.[1]) return sshMatch[1].toLowerCase();

  // URL format: https://github.com/owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/gu, "").split("/");
    if (segments.length >= 2 && segments[0] && segments[1]) {
      const repo = segments[1].replace(/\.git$/iu, "");
      return `${segments[0]}/${repo}`.toLowerCase();
    }
  } catch {
    // Fall through to plain owner/repo check.
  }

  // Plain owner/repo(.git)
  const slugMatch = /^([^/\s]+\/[^/\s]+?)(?:\.git)?$/u.exec(trimmed);
  if (slugMatch?.[1]) return slugMatch[1].toLowerCase();

  return null;
}

export function extractPrFromText(text: string): string | null {
  const ghPrUrl = /https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/iu.exec(text);
  if (ghPrUrl?.[2]) return ghPrUrl[2];
  return null;
}

export interface ProjectMatchCandidate {
  id: string;
  name: string;
  kind?: string;
  gitRemoteUrl?: string | null;
}

export function matchProjectByRepo<T extends ProjectMatchCandidate>(
  projects: readonly T[],
  repo: string,
): T | null {
  const trimmed = repo.trim();
  if (!trimmed) return null;
  const targetSlug = normalizeRepoSlug(trimmed);
  const lower = trimmed.toLowerCase();

  if (targetSlug) {
    const bySlug = projects.find(
      (project) => project.gitRemoteUrl && normalizeRepoSlug(project.gitRemoteUrl) === targetSlug,
    );
    if (bySlug) return bySlug;
  }

  const byId = projects.find((project) => project.id === trimmed);
  if (byId) return byId;

  const byName = projects.find((project) => project.name.toLowerCase() === lower);
  if (byName) return byName;

  if (targetSlug) {
    const repoName = targetSlug.split("/")[1];
    if (repoName) {
      const byRepoName = projects.find((project) => project.name.toLowerCase() === repoName);
      if (byRepoName) return byRepoName;
    }
  }

  return null;
}

export function formatPromptWithPr(prompt: string, pr: string | null): string {
  if (!pr) return prompt;
  const normalized = pr.replace(/^#/u, "").trim();
  if (!normalized) return prompt;
  const alreadyMentioned =
    prompt.includes(pr) ||
    new RegExp(
      `(?:PR\\s*#|/pull/)${normalized.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`,
      "iu",
    ).test(prompt);
  if (alreadyMentioned) return prompt;
  const label = /^\d+$/u.test(normalized) ? `PR #${normalized}` : normalized;
  return prompt.length > 0 ? `Regarding ${label}:\n\n${prompt}` : `Regarding ${label}`;
}
