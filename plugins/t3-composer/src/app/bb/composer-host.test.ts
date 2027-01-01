// @vitest-environment jsdom
import { afterEach, expect, it } from "vite-plus/test";
import { composerHost, markComposerHost } from "./composer-host";

afterEach(() => {
  document.body.innerHTML = "";
});

function composer(wrapper: string) {
  document.body.innerHTML = `<div ${wrapper}><div data-composer-box><form data-t3-composer></form></div></div>`;
  return document.querySelector("form")!;
}

it("keeps the mark until the last of two holders clears it", () => {
  const form = composer("data-follow-up-composer");
  const host = composerHost(form)!;
  const first = markComposerHost(form, "data-t3-permission-host");
  const second = markComposerHost(form, "data-t3-permission-host");
  first();
  expect(host.hasAttribute("data-t3-permission-host")).toBe(true);
  second();
  expect(host.hasAttribute("data-t3-permission-host")).toBe(false);
});
