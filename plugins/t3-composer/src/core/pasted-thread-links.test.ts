import { describe, expect, it } from "vite-plus/test";
import type { ThreadLinkParser } from "./pasted-thread-link-candidates";
import { findPastedThreadLinks } from "./pasted-thread-links";

const origin = "https://bb.test";
const threadId = "thr_86mb5jjzi9";
const projectId = "proj_khiw2za95v";
const personalProjectId = "proj_personal";
const projectLink = `${origin}/projects/${projectId}/threads/${threadId}`;
const projectlessLink = `${origin}/threads/thr_dcwivn5n8w/`;
const links = new Map([
  [projectLink, { threadId, projectId }],
  [projectlessLink, { threadId: "thr_dcwivn5n8w", projectId: personalProjectId }],
]);
const parseLink: ThreadLinkParser = (url) => links.get(url) ?? null;

describe("findPastedThreadLinks", () => {
  it("asks bb about whole URL tokens only", () => {
    const text = [
      `x${projectLink}`,
      `ftp:${projectLink}`,
      `${projectLink}x`,
      `${projectLink}?view=detail`,
    ].join("\n\n");

    expect(findPastedThreadLinks({ text, parseLink })).toEqual([]);
  });
});
