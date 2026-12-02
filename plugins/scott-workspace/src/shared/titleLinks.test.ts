// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/titleLinks.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { shortUrl, titleParts } from "./titleLinks";

describe("shortUrl", () => {
  it("keeps the host and the first path segment of an x.com link", () => {
    expect(
      shortUrl("https://x.com/maraquinn/status/2000000000000000001?a=AbCdEf1234567890Gh&s=46"),
    ).toBe("x.com/maraquinn");
  });

  it("drops the scheme, www., a long query string and the fragment", () => {
    expect(
      shortUrl(
        "http://www.example.com/docs/page?utm_source=a&utm_medium=b&utm_campaign=c&ref=very-long-value-0123456789#section-3",
      ),
    ).toBe("example.com/docs");
  });

  it("is the bare host for a root link", () => {
    expect(shortUrl("https://example.com/")).toBe("example.com");
    expect(shortUrl("https://example.com?x=1")).toBe("example.com");
  });

  it("shortens a long first segment", () => {
    expect(shortUrl("https://github.com/a-very-long-organisation-name-here/repo")).toBe(
      "github.com/a-very-long-organisatio…",
    );
  });
});

describe("titleParts", () => {
  it("splits text from a link and keeps the raw URL for opening", () => {
    const url = "https://x.com/theoframes/status/2000000000000000002?a=IjKlMn1234567890OpQ&s=46";
    expect(titleParts(`Optimization ${url}`)).toEqual([
      { text: "Optimization " },
      { url, label: "x.com/theoframes" },
    ]);
  });

  it("chips every link in a title, in order", () => {
    expect(
      titleParts("Compare https://x.com/a/status/1?s=46 and https://example.com/b/issue/2 today"),
    ).toEqual([
      { text: "Compare " },
      { url: "https://x.com/a/status/1?s=46", label: "x.com/a" },
      { text: " and " },
      { url: "https://example.com/b/issue/2", label: "example.com/b" },
      { text: " today" },
    ]);
  });

  it("is one chip for a title that is only a URL", () => {
    expect(titleParts("https://x.com/lenadraws/status/2000000000000000003?a=QrStUvW&s=46")).toEqual(
      [
        {
          url: "https://x.com/lenadraws/status/2000000000000000003?a=QrStUvW&s=46",
          label: "x.com/lenadraws",
        },
      ],
    );
  });

  it("leaves trailing punctuation out of the link", () => {
    expect(titleParts("look into https://example.com/, for bgs")).toEqual([
      { text: "look into " },
      { url: "https://example.com/", label: "example.com" },
      { text: ", for bgs" },
    ]);
  });

  it("is the plain title when there is no link", () => {
    expect(titleParts("Size guide concentric radius")).toEqual([
      { text: "Size guide concentric radius" },
    ]);
    expect(titleParts("")).toEqual([{ text: "" }]);
  });
});
