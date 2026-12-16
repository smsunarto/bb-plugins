import { createHash, randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  experimental_selectedSkillMentions as selectedSkills,
  type PromptInput,
  type skillsConfigureParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { z } from "zod";

type Roots = z.infer<typeof skillsConfigureParamsSchema>["roots"];

export function skillCatalog(roots: Roots) {
  const paths = new Map<string, string>();
  const rows: string[] = [];
  for (const { path, skills } of roots) {
    for (const { name, description } of skills) {
      if (paths.has(name)) continue;
      const file = join(path, name, "SKILL.md");
      paths.set(name, file);
      rows.push(JSON.stringify({ name, file, description }));
    }
  }
  const text = rows.length ? `<bb_skills>\n${rows.join("\n")}\n</bb_skills>` : "";
  return { paths, text, digest: createHash("sha256").update(text).digest("hex") };
}

export type Catalog = ReturnType<typeof skillCatalog>;

function imagePath(url: string, tempDir: string, files: string[]) {
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z\d+/]+=*)$/.exec(url);
  if (match?.[2]) {
    const path = join(tempDir, randomUUID() + "." + match[1]);
    writeFileSync(path, Buffer.from(match[2], "base64"), { mode: 0o600, flag: "wx" });
    files.push(path);
    return path;
  } else if (/^https?:\/\//.test(url)) return url;
  else throw new Error("Nanocode received an unsupported image attachment.");
}

// exec accepts text on stdin. Keep attachments on the checkout host and
// distinguish explicit skill selections from ordinary slash-prefixed text.
export function prompt(input: PromptInput[], skills: Catalog, tempDir: string) {
  const chunks: string[] = [];
  const files: string[] = [];
  const cleanup = () => files.forEach((path) => rmSync(path, { force: true }));
  try {
    for (const part of input) {
      if (part.type === "text") {
        for (const { resource } of selectedSkills(part)) {
          const file = skills.paths.get(resource.name);
          if (file) chunks.push(`<selected_skill>${JSON.stringify(file)}</selected_skill>`);
        }
        chunks.push(part.text);
        continue;
      }
      const path = part.type === "image" ? imagePath(part.url, tempDir, files) : part.path;
      chunks.push(
        JSON.stringify({ attachment: part.type === "localFile" ? "file" : "image", path }),
      );
    }
    const text = chunks.join("\n");
    if (!text.trim()) throw new Error("Nanocode requires a prompt or attachment.");
    return { text, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
