/**
 * Lays out a small phone-sized page in Chromium, with touch and a coarse pointer, and checks what
 * phoneLayoutIssues reports.
 */
import { expect, test } from "vite-plus/test";
import { phoneLayoutScript, pluginLayoutRoots, type PhoneLayoutIssue } from "./phone-layout";

test("checks the matching host-rendered plugin settings page, including labels marked up as prose", () => {
  document.body.innerHTML = `<main data-page-scroll-viewport>
    <a style="display:block;height:44px" href="/settings/plugins/example?view=installed">Plugin details</a>
    <header><button role="switch" style="width:28px;height:16px"></button></header>
    <div data-settings-anchor="Local server">
      <div data-control-placement="trailing" style="width:130px">
        <div>
          <div><p>Enable the local server on each machine</p></div>
          <p>Provides annotation tools outside of bb.</p>
        </div>
      </div>
    </div>
  </main>`;
  const issues = (id: string) =>
    JSON.parse(
      // oxlint-disable-next-line no-eval -- the script goes to a page as text, as agent-browser sends it
      (0, eval)(phoneLayoutScript(pluginLayoutRoots(id))) as string,
    ) as PhoneLayoutIssue[];
  expect(issues("example").map((issue) => issue.kind)).toEqual(["target", "wrap"]);
  expect(issues("exam")).toEqual([]);
});
