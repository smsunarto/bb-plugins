import { describe, expect, test } from "vitest";
import { normalizeIconName } from "../contract/icon.ts";
import { iconTag } from "../contract/rpc.ts";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  firstResult,
} from "../../test/test-host.ts";

/** The smallest valid PNG: one transparent pixel. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const pngUrl = (bytes: Buffer, type = "png") =>
  `data:image/${type};base64,${bytes.toString("base64")}`;
const PNG_URL = pngUrl(PNG);

/** The same PNG with its header claiming `width` x `height`: only the header is read. */
function pngSized(width: number, height: number): Buffer {
  const bytes = Buffer.from(PNG);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function iconHost() {
  const s = await captainSession();
  const cli = (argv: string[]) => s.asJson(["icon", ...argv]);
  const icons = async () => (await s.rpc<{ captains: unknown[] }>("captainIcons")).captains;
  return {
    ...s,
    cli,
    cliOk: async (argv: string[], match: Record<string, unknown>) => {
      const { result } = await cli(argv);
      expectCliOk(result);
      expect(firstResult(result)).toMatchObject(match);
      return result;
    },
    cliFail: async (argv: string[], ...snips: string[]) =>
      expectCliRefused((await cli(argv)).result, ...snips),
    setIcon: (icon: unknown) => s.rpc("setIcon", { captainId: s.captainId, icon }),
    expectIcon: async (expected: unknown) =>
      expect(await icons()).toEqual([{ threadId: s.captainId, name: "Plugins", icon: expected }]),
    expectNoCaptain: async () => expect(await icons()).toEqual([]),
  };
}

describe("a Captain's icon", () => {
  test("is the default glyph until set, for Captains only, and the thread's title is the name alone", async () => {
    const { host, captainId, expectIcon } = await iconHost();
    expect(host.threads.get(captainId)?.title).toBe("Plugins");
    host.addThread({ id: "thr_other" });
    await expectIcon({ kind: "default" });
  });

  test("`bb captain icon` stores a bb icon name in bb's PascalCase, and says it was not checked", async () => {
    const { cli, cliOk, cliFail, expectIcon } = await iconHost();
    const set = await cliOk(["star"], { state: "set", icon: { kind: "icon", name: "Star" } });
    expect(set.stderr).toContain("not checked against bb's icon set");
    await expectIcon({ kind: "icon", name: "Star" });

    await cli(["ai-brain-01"]);
    await expectIcon({ kind: "icon", name: "AiBrain01" });
    await cliOk([], { state: "current", icon: { name: "AiBrain01" } });

    await cliFail(["9lives"], "is not an icon name");
    await expectIcon({ kind: "icon", name: "AiBrain01" });
  });

  test("reads names as bb spells them", () => {
    expect(normalizeIconName("target")).toBe("Target");
    expect(normalizeIconName("ai_brain_01")).toBe("AiBrain01");
    expect(normalizeIconName("aiBrain01")).toBe("AiBrain01");
    expect(normalizeIconName("SHIP-WHEEL")).toBe("ShipWheel");
    expect(normalizeIconName("9lives")).toBeNull();
  });

  test("the CLI sets names only, and refuses a value that looks like a file", async () => {
    const { cli, cliFail, expectIcon } = await iconHost();
    await cli(["Target"]);
    for (const value of ["./crest.png", "crest.png", "/tmp/crest", ".crest"]) {
      await cliFail([value], "looks like a file; the CLI sets icon names only");
    }
    await expectIcon({ kind: "icon", name: "Target" });
  });

  test("clearing it, from the CLI or settings, returns to the default glyph", async () => {
    const { cli, cliOk, cliFail, setIcon, expectIcon } = await iconHost();
    await cli(["Star"]);
    await cliOk(["--clear"], { state: "cleared", icon: { kind: "default" } });
    await expectIcon({ kind: "default" });

    await setIcon({ kind: "icon", name: "Brain" });
    expect(await setIcon(null)).toEqual({ kind: "default" });
    await expectIcon({ kind: "default" });
    await cliFail(["Star", "--clear"]);
  });

  test("settings stores canonical base64 for the validated PNG, and refuses any other image", async () => {
    const { setIcon, expectIcon, invalidations, captainId } = await iconHost();
    const canonical = { kind: "image", src: PNG_URL };
    for (const src of [PNG_URL, PNG_URL.replace(/=+$/u, "")]) {
      await setIcon(null);
      await expectIcon({ kind: "default" });
      const before = invalidations().length;
      expect(await setIcon({ kind: "image", src })).toEqual(canonical);
      expect(invalidations().slice(before)).toContain(iconTag(captainId));
      await expectIcon(canonical);
    }

    // Cut short: no closing IEND chunk.
    const truncated = PNG.subarray(0, -12);
    // Just over 16 KB, still inside the contract's data URL length.
    const big = Buffer.concat([PNG, Buffer.alloc(16 * 1024 + 1 - PNG.length)]);
    for (const [bytes, pattern] of [
      [Buffer.from("hello"), /not a complete PNG/u],
      [truncated, /not a complete PNG/u],
      [pngSized(97, 96), /97x96 px; the most is 96x96/u],
      [big, /the most is 16 KB/u],
    ] as const) {
      await expect(setIcon({ kind: "image", src: pngUrl(bytes) })).rejects.toThrow(pattern);
    }
    // Any other type fails the contract before it reaches the check.
    for (const type of ["jpeg", "gif", "webp", "svg+xml"]) {
      await expect(setIcon({ kind: "image", src: pngUrl(PNG, type) })).rejects.toThrow();
    }
    await expectIcon(canonical);
  });

  test("an invalid stored row reads as the default, and a set icon replaces it", async () => {
    const { host, setIcon, expectIcon, captainId } = await iconHost();
    for (const bad of [
      { kind: "image", src: pngUrl(Buffer.from("<svg/>"), "svg+xml") },
      { kind: "icon", name: "not a name" },
    ]) {
      host.server.store.setCaptainIcon(captainId, bad as never, 0);
      await expectIcon({ kind: "default" });
    }
    await setIcon({ kind: "icon", name: "Brain" });
    await expectIcon({ kind: "icon", name: "Brain" });
  });

  test("survives a plugin reload: the reloaded plugin still serves it", async () => {
    const { host, cli, expectIcon } = await iconHost();
    await cli(["Brain"]);
    await host.reload();
    await expectIcon({ kind: "icon", name: "Brain" });
  });

  test("new and archive refresh the icon reads; an archived Captain leaves the list and loses its row", async () => {
    const { host, captainId, run, expectNoCaptain, invalidations } = await iconHost();
    expect(invalidations()).toContain(iconTag(captainId));
    await run(["icon", "Star", "--captain", captainId]);
    const before = invalidations().length;
    await run(["archive", "--captain", captainId]);
    expect(invalidations().slice(before)).toContain(iconTag(captainId));
    await expectNoCaptain();
    // The row is gone, not just hidden: the store reads the default for it.
    expect(host.server.store.captainIcon(captainId)).toEqual({ kind: "default" });
  });
});
