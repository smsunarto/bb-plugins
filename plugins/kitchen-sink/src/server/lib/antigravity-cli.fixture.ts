import { onTestFinished } from "vite-plus/test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in `agy`: a shell script that finds its own folder as `$DIR`. */
export async function fakeBinary(script: string) {
  const dir = await mkdtemp(join(tmpdir(), "ks-agy-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "agy");
  await writeFile(path, `#!/bin/sh\n${script.replaceAll("$DIR", dir)}\n`);
  await chmod(path, 0o755);
  return { dir, binary: () => path };
}

/** The text of a file the stand-in writes, once it is there. */
export async function written(dir: string, name: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = await readFile(join(dir, name), "utf8").catch(() => "");
    if (text.endsWith("\n")) return text.trim();
    await wait(20);
  }
  throw new Error(`The stand-in wrote no ${name}`);
}

/** Fails unless the process whose id the stand-in wrote to `child` ends. */
export async function expectEnded(dir: string): Promise<void> {
  const pid = Number(await written(dir, "child"));
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    // On Linux it can stay as a zombie until its new parent collects it.
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    if (stat.includes(") Z ")) return;
    await wait(20);
  }
  throw new Error("The stand-in's child is still running");
}
