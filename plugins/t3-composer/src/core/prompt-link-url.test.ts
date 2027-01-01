import { describe, expect, it } from "vite-plus/test";
import {
  buildPromptLinkUrl,
  extractPrFromText,
  formatPromptWithPr,
  matchProjectByRepo,
  normalizeRepoSlug,
  parsePromptLinkUrl,
  stripPromptLinkFromUrl,
} from "./prompt-link-url";

describe("prompt-links url", () => {
  it("builds and parses hash-based prompt links cleanly with context fields", () => {
    const { url, truncated } = buildPromptLinkUrl("https://bb.local:3000", {
      prompt: "Investigate flaky test",
      repo: "smsunarto/bb-plugins",
      pr: "128",
      provider: "codex",
      model: "gpt-5",
    });

    expect(truncated).toBe(false);
    expect(url).toMatch(/^https:\/\/bb\.local:3000\/#bb-prompt\?/);

    const parsed = parsePromptLinkUrl(url);
    expect(parsed).toEqual({
      opensCompose: true,
      prompt: "Investigate flaky test",
      repo: "smsunarto/bb-plugins",
      pr: "128",
      provider: "codex",
      model: "gpt-5",
      strippedCount: 0,
      truncated: false,
      targetThreadId: null,
    });
  });

  it("parses compact hash, query bb_prompt, query prompt, and targeted thread paths", () => {
    const compact = parsePromptLinkUrl("https://bb.local/#bb-prompt=Hello%20world");
    expect(compact?.prompt).toBe("Hello world");

    const query = parsePromptLinkUrl(
      "https://bb.local/projects/proj_1/threads/thr_abc?bb_prompt=Fix+bug&repo=org/app&provider=claude&model=opus&pr=99",
    );
    expect(query).toEqual({
      opensCompose: false,
      prompt: "Fix bug",
      repo: "org/app",
      pr: "99",
      provider: "claude",
      model: "opus",
      strippedCount: 0,
      truncated: false,
      targetThreadId: "thr_abc",
    });

    const plainQuery = parsePromptLinkUrl("https://bb.local/?prompt=Simple&repo=org/app");
    expect(plainQuery?.prompt).toBe("Simple");
    expect(plainQuery?.repo).toBe("org/app");
  });

  it("strips prompt link params from URL while preserving unrelated path and query params", () => {
    expect(
      stripPromptLinkFromUrl(
        "https://bb.local/projects/p1/threads/t1?tab=diff#bb-prompt?prompt=hi",
      ),
    ).toBe("/projects/p1/threads/t1?tab=diff");

    expect(
      stripPromptLinkFromUrl(
        "https://bb.local/?foo=bar&bb_prompt=hello&repo=a/b&provider=codex&model=gpt-5&pr=1#section",
      ),
    ).toBe("/?foo=bar#section");
  });

  it("normalizes git remotes, extracts GitHub PR numbers, and matches projects by repo", () => {
    expect(normalizeRepoSlug("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeRepoSlug("git@github.com:Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeRepoSlug("ssh://git@github.com/Owner/Repo")).toBe("owner/repo");
    expect(normalizeRepoSlug("Owner/Repo")).toBe("owner/repo");

    expect(extractPrFromText("Please review https://github.com/acme/web/pull/456 soon")).toBe(
      "456",
    );
    expect(extractPrFromText("No PR link here")).toBeNull();

    const projects = [
      { id: "p1", name: "bb-plugins", gitRemoteUrl: "git@github.com:smsunarto/bb-plugins.git" },
      { id: "p2", name: "website", gitRemoteUrl: "https://github.com/acme/website.git" },
    ];
    expect(matchProjectByRepo(projects, "smsunarto/bb-plugins")?.id).toBe("p1");
    expect(matchProjectByRepo(projects, "https://github.com/acme/website")?.id).toBe("p2");
    expect(matchProjectByRepo(projects, "website")?.id).toBe("p2");
    expect(matchProjectByRepo(projects, "unknown/repo")).toBeNull();
  });

  it("prepends PR context only when not already mentioned in prompt", () => {
    expect(formatPromptWithPr("Review the diff", "42")).toBe(
      "Regarding PR #42:\n\nReview the diff",
    );
    expect(formatPromptWithPr("Review PR #42 diff", "42")).toBe("Review PR #42 diff");
    expect(formatPromptWithPr("Check https://github.com/a/b/pull/42", "42")).toBe(
      "Check https://github.com/a/b/pull/42",
    );
  });
});
