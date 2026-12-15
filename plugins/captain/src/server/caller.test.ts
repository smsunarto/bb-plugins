import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, test } from "vitest";
import { readCallerFile } from "./caller.ts";
import { DRIVE_FILE_MAX_BYTES } from "./drive.ts";
import { Refusal } from "./output.ts";

const LIMIT_ERROR = "HTTP 413: File size 27900506 bytes exceeds the 25 MB limit";
const PRIMARY_HOST = "host_server";
const REMOTE_HOST = "host_mac";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "captain-caller-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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
      threads: {
        get: async () => ({ environmentId: "env_1" }),
      },
      environments: {
        get: async () => ({ hostId }),
      },
      system: {
        config: async () => ({ primaryHostId }),
      },
      files: {
        read: async () => {
          if (options.readError) throw options.readError;
          return { contentEncoding: "utf8", content: options.readContent ?? "" };
        },
      },
    } as unknown as BbPluginApi["sdk"],
  };
}

function ctx(cwd: string, threadId?: string): PluginCliContext {
  return {
    cwd,
    ...(threadId === undefined ? {} : { threadId }),
  } as PluginCliContext;
}

describe("readCallerFile", () => {
  test("falls back to local read on HTTP 413 when caller is on primaryHostId and maxBytes exceeds default", async () => {
    const dir = tempDir();
    const path = join(dir, "export.ndjson");
    const payload = '{"kind":"meta"}\n{"kind":"task","key":"BBP-1"}\n';
    writeFileSync(path, payload, "utf8");

    const bb = fakeBb({ readError: new Error(LIMIT_ERROR), hostId: PRIMARY_HOST });
    await expect(readCallerFile(bb, ctx(dir), path, Infinity)).resolves.toBe(payload);
    await expect(readCallerFile(bb, ctx(dir, "thr_cap"), path, Infinity)).resolves.toBe(payload);
  });

  test("rejects non-UTF-8 files on the local 413 fallback", async () => {
    const dir = tempDir();
    const path = join(dir, "binary.bin");
    writeFileSync(path, Buffer.from([0xff, 0xfe, 0x00, 0x01]));

    const bb = fakeBb({ readError: new Error(LIMIT_ERROR), hostId: PRIMARY_HOST });
    await expect(readCallerFile(bb, ctx(dir), path, Infinity)).rejects.toThrow(
      `${path} is not UTF-8 text`,
    );
  });

  test("enforces finite maxBytes and surfaces local read errors on the local 413 fallback", async () => {
    const dir = tempDir();
    const path = join(dir, "large.txt");
    writeFileSync(path, "x".repeat(DRIVE_FILE_MAX_BYTES + 10), "utf8");

    const bb = fakeBb({ readError: new Error(LIMIT_ERROR), hostId: PRIMARY_HOST });
    const limit = DRIVE_FILE_MAX_BYTES + 5;
    await expect(readCallerFile(bb, ctx(dir), path, limit)).rejects.toThrow(
      `${path} is over ${limit} bytes`,
    );

    const missing = join(dir, "missing.ndjson");
    await expect(readCallerFile(bb, ctx(dir), missing, Infinity)).rejects.toThrow(
      `could not read ${missing}:`,
    );
  });

  test("refuses HTTP 413 on a remote host without reading server disk", async () => {
    const dir = tempDir();
    const path = join(dir, "export.ndjson");
    writeFileSync(path, "server-local secret", "utf8");

    const bb = fakeBb({
      readError: new Error(LIMIT_ERROR),
      hostId: REMOTE_HOST,
      primaryHostId: PRIMARY_HOST,
    });
    const err = await readCallerFile(bb, ctx(dir, "thr_remote"), path, Infinity).catch((e) => e);
    expect(err).toBeInstanceOf(Refusal);
    expect((err as Refusal).message).toContain(`could not read ${path}: ${LIMIT_ERROR}`);
  });

  test("refuses HTTP 413 when using the default maxBytes limit", async () => {
    const dir = tempDir();
    const path = join(dir, "brief.md");
    writeFileSync(path, "local content", "utf8");

    const bb = fakeBb({ readError: new Error(LIMIT_ERROR), hostId: PRIMARY_HOST });
    const err = await readCallerFile(bb, ctx(dir), path).catch((e) => e);
    expect(err).toBeInstanceOf(Refusal);
    expect((err as Refusal).message).toContain(`could not read ${path}: ${LIMIT_ERROR}`);
  });

  test("reports the caller maxBytes limit when sdk files.read returns an oversized file", async () => {
    const dir = tempDir();
    const path = join(dir, "small-limit.txt");
    const bb = fakeBb({ readContent: "hello world", hostId: PRIMARY_HOST });
    await expect(readCallerFile(bb, ctx(dir), path, 5)).rejects.toThrow(`${path} is over 5 bytes`);
  });
});
