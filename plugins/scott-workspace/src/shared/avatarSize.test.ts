// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/avatarSize.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { avatarSources, sizedAvatar } from "./avatarSize";

const slack = (size: number, ext = "jpg") =>
  `https://avatars.slack-edge.com/2026-01-02/1234567890_abcdef0123456789_${size}.${ext}`;
const asana = (size: number) =>
  `https://s3.amazonaws.com/profile_photos/1234.5678.AbCdEf_${size}x${size}.png`;

describe("sizedAvatar", () => {
  it("asks Slack for the smallest photo that covers the face in device pixels", () => {
    expect(sizedAvatar(slack(48), 28 * 2)).toBe(slack(72));
    expect(sizedAvatar(slack(48), 36 * 3)).toBe(slack(192));
    expect(sizedAvatar(slack(48), 16 * 2)).toBe(slack(32));
    expect(sizedAvatar(slack(72, "png"), 20 * 2)).toBe(slack(48, "png"));
    expect(sizedAvatar(slack(48), 2000)).toBe(slack(512));
  });

  it("asks Gravatar (Slack’s default faces) for the exact size and keeps its fallback image", () => {
    const url =
      "https://secure.gravatar.com/avatar/0123456789abcdef0123456789abcdef.jpg?s=48&d=https%3A%2F%2Fa.slack-edge.com%2Fdf10d%2Fimg%2Favatars%2Fava_0001-48.png";
    const sized = new URL(sizedAvatar(url, 28 * 2));
    expect(sized.searchParams.get("s")).toBe("56");
    expect(sized.searchParams.get("d")).toBe(
      "https://a.slack-edge.com/df10d/img/avatars/ava_0001-48.png",
    );
  });

  it("asks Asana for the smallest of its photo sizes that covers the face", () => {
    expect(sizedAvatar(asana(60), 28 * 2)).toBe(asana(60));
    expect(sizedAvatar(asana(60), 36 * 3)).toBe(asana(128));
    expect(sizedAvatar(asana(60), 16 * 2)).toBe(asana(36));
  });

  it("leaves a URL it does not know alone", () => {
    for (const url of [
      "https://example.com/faces/ines_48.jpg",
      "https://avatars.slack-edge.com/2026-01-02/1234_abcd_original.png",
      "https://avatars.slack-edge.com/2026-01-02/1234_abcd_57.jpg",
      "http://avatars.slack-edge.com/x_48.jpg",
      "data:image/png;base64,AAAA",
      "not a url",
      "https://secure.gravatar.com/avatar/0123.jpg",
    ])
      expect(sizedAvatar(url, 56)).toBe(url);
  });

  it("leaves the URL alone without a size to fit", () => {
    expect(sizedAvatar(slack(48), 0)).toBe(slack(48));
    expect(sizedAvatar(slack(48), Number.NaN)).toBe(slack(48));
  });
});

describe("avatarSources", () => {
  it("tries the sized picture first, then the stored one", () => {
    expect(avatarSources(slack(48), 56)).toEqual([slack(72), slack(48)]);
  });

  it("tries the stored picture once when it already fits, and nothing without one", () => {
    expect(avatarSources("https://example.com/faces/sol.png", 56)).toEqual([
      "https://example.com/faces/sol.png",
    ]);
    expect(avatarSources(slack(72), 56)).toEqual([slack(72)]);
    expect(avatarSources(undefined, 56)).toEqual([]);
  });
});
