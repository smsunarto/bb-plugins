// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CommentProvider } from "../../shared/contract.js";
import { CommentProviderAvatar } from "./provider-logo.js";

afterEach(cleanup);

describe("CommentProviderAvatar", () => {
  it("delegates the declared logo and labels the avatar by provider name", () => {
    const provider: CommentProvider = {
      id: "codex",
      name: "Codex",
      logoUrl: "/api/v1/system/providers/codex/logo",
      icon: null,
      strings: { iconTint: null },
    };
    const { container } = render(<CommentProviderAvatar provider={provider} />);

    expect(screen.getByRole("img", { name: "Codex" })).toBeTruthy();
    const mask = container.querySelector("[data-provider-logo]");
    expect(mask?.getAttribute("data-provider-logo")).toBe("/api/v1/system/providers/codex/logo");
    expect(mask?.getAttribute("data-provider-id")).toBe("codex");
    expect(container.querySelector("svg > title")).toBeNull();
  });

  it("falls back to the generic agent glyph when no provider resolves", () => {
    const { container } = render(<CommentProviderAvatar provider={null} />);

    expect(screen.getByRole("img", { name: "Agent" })).toBeTruthy();
    expect(container.querySelector("[data-provider-logo]")).toBeNull();
  });
});
