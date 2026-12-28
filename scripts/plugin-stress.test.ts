import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { catalogListing } from "../plugins/agent-instructions/src/catalog/contract";
import { storedAnnotationSchema } from "../plugins/agentation/lib/afs";
import { ruleSchema } from "../plugins/slopcop/lib/types";
import { hostRowsSchema } from "../plugins/source-control/src/core/review";
import { installStressData, stressData } from "./plugin-stress";

test("fixture data fits the plugins' real read contracts and pagination limits", () => {
  const data = stressData("huge", Date.now());
  expect(catalogListing.parse(data.catalog).docs).toHaveLength(1000);
  expect(ruleSchema.array().parse(data.rules)).toHaveLength(1000);
  expect(data.runs).toHaveLength(50);
  expect(storedAnnotationSchema.array().parse(data.annotations)).toHaveLength(1000);
  const rows = Object.values(data.byHost).flatMap(
    (value) => hostRowsSchema.parse(value).read?.rows ?? [],
  );
  expect(new Set(rows.map((row) => row.key)).size).toBe(1000);
});

test("preview toggles a real RPC read, persists on reload and leaves other pages alone", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.method === "GET"
        ? new Response("<!DOCTYPE html><body></body>", { headers: { "content-type": "text/html" } })
        : Response.json({ ok: true, result: "original" }),
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await installStressData(page, server.url.origin);
    const read = (method: string) =>
      page.evaluate(async (method) => {
        const response = await fetch("/api/v1/plugins/" + method, {
          method: "POST",
          body: "{}",
          headers: { "Content-Type": "application/json" },
        });
        return (await response.json()).result;
      }, method);
    await page.goto(new URL("/plugins/slopcop/slopcop", server.url).href);
    expect((await read("slopcop/rpc/listRules")).rules).toHaveLength(3);
    for (const [key, label, count] of [
      ["worst", "Worst case", 12],
      ["empty", "Empty", 0],
      ["one", "One", 1],
      ["huge", "1,000 rows", 1000],
    ] as const) {
      await page.getByRole("link", { name: label, exact: true }).click();
      await page.waitForURL((url) => url.searchParams.get("data") === key);
      expect(new URL(page.url()).searchParams.get("data")).toBe(key);
      expect((await read("slopcop/rpc/listRules")).rules).toHaveLength(count);
    }
    await page.reload();
    expect((await read("slopcop/rpc/listRules")).rules).toHaveLength(1000);
    expect(await read("agentation/rpc/listAnnotations")).toBe("original");
    await page.goto(server.url.href);
    expect(await page.getByRole("navigation", { name: "Preview data" }).count()).toBe(0);
    expect(await read("slopcop/rpc/listRules")).toBe("original");
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30000);
