import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { readCallerFile } from "./caller.ts";
import { DRIVE_FILE_MAX_BYTES } from "./drive.ts";

const LIMIT_ERROR = "HTTP 413: File size 27900506 bytes exceeds the 25 MB limit";
const PRIMARY_HOST = "host_server";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "captain-caller-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBb(options: {
  readError?: Error;
  readContent?: string;
  hostId?: string;
  primaryHostId?: string | null;
}): Pick<BbPluginApi, "sdk"> {
  const hostId = options.hostId ?? PRIMARY_HOST;
  const primaryHostId = options.primaryHostId === undefined ? PRIMARY_HOST : options.primaryHostId;
  return {
    sdk: {
      threads: { get: async () => ({ environmentId: "env_1" }) },
      environments: { get: async () => ({ hostId }) },
      system: { config: async () => ({ primaryHostId }) },
      files: {
        read: async () => {
          if (options.readError) throw options.readError;
          return { contentEncoding: "utf8", content: options.readContent ?? "" };
        },
      },
    } as unknown as BbPluginApi["sdk"],
  };
}

const ctx = (cwd: string, threadId?: string) =>
  ({ cwd, ...(threadId === undefined ? {} : { threadId }) }) as PluginCliContext;

function writeFixture(name: string, content: string | Buffer): { dir: string; path: string } {
  const dir = tempDir();
  const path = join(dir, name);
  writeFileSync(path, content);
  return { dir, path };
}

describe("readCallerFile", () => {
  const limitBb = (opts: Parameters<typeof fakeBb>[0] = {}) =>
    fakeBb({ readError: new Error(LIMIT_ERROR), hostId: PRIMARY_HOST, ...opts });

  test("rejects non-UTF-8 files on the local 413 fallback", async () => {
    const { dir, path } = writeFixture("binary.bin", Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    await expect(readCallerFile(limitBb(), ctx(dir), path, Infinity)).rejects.toThrow(
      `${path} is not UTF-8 text`,
    );
  });

  test("enforces finite maxBytes and surfaces local read errors on the local 413 fallback", async () => {
    const { dir, path } = writeFixture("large.txt", "x".repeat(DRIVE_FILE_MAX_BYTES + 10));
    const bb = limitBb();
    const limit = DRIVE_FILE_MAX_BYTES + 5;
    await expect(readCallerFile(bb, ctx(dir), path, limit)).rejects.toThrow(
      `${path} is over ${limit} bytes`,
    );

    const missing = join(dir, "missing.ndjson");
    await expect(readCallerFile(bb, ctx(dir), missing, Infinity)).rejects.toThrow(
      `could not read ${missing}:`,
    );
  });
});
