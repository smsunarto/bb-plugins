import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { posix } from "node:path";
import { hostContract } from "../contract/host.ts";
import type { DocumentSource, DocumentFile } from "../contract/documents.ts";
import { documentBoundary, MAX_TEXT_BYTES } from "../core/document-paths.ts";

function missing(error: unknown) {
  return error instanceof Error && /ENOENT|Path does not exist/.test(error.message);
}

export function relativeDocumentQuery(root: string, query: string | undefined): string | undefined {
  if (!query) return undefined;
  if (root.toLowerCase().includes(query.toLowerCase())) return undefined;
  const parts = root.split("/");
  for (let index = 0; index < parts.length; index++) {
    const suffix = parts.slice(index).join("/");
    if (query.toLowerCase().startsWith(`${suffix.toLowerCase()}/`))
      return query.slice(suffix.length + 1) || undefined;
  }
  return query;
}

export function documentHandlers(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  async function resolve(source: DocumentSource) {
    const project = await bb.sdk.projects.get({ projectId: source.projectId });
    const registered = project.sources.find((s) => s.id === source.sourceId);
    if (!registered || registered.hostId !== source.hostId || registered.path !== source.rootPath)
      throw new Error("This checkout moved or was removed. Select it again.");
    const machine = await bb.sdk.hosts.get({ hostId: source.hostId });
    if (machine.status !== "connected")
      throw new Error(`${machine.name} is offline. Choose a connected checkout or reconnect it.`);
    return source;
  }
  async function inspect(source: DocumentSource, path: string, readOnlyLinks = false) {
    return host.call(
      "inspectPath",
      { rootPath: source.rootPath, path, readOnlyLinks },
      { hostId: source.hostId, timeoutMs: 15_000 },
    );
  }
  async function fileTarget(file: DocumentFile, readOnlyLinks = false) {
    await resolve(file);
    let boundary = documentBoundary(file.path);
    if (boundary === null)
      throw new Error(
        "Choose an instruction, skill, or supporting text file inside an authored directory.",
      );
    const inspected = await inspect(file, file.path, readOnlyLinks);
    const resolvedPath = inspected.resolvedPath ?? file.path;
    boundary = documentBoundary(resolvedPath);
    if (boundary === null)
      throw new Error("Linked target is not an authored instruction or skill file.");
    return {
      inspected,
      path: posix.join(inspected.rootPath, resolvedPath),
      rootPath: posix.join(inspected.rootPath, boundary),
    };
  }
  return {
    async documentSources() {
      const [projects, hosts] = await Promise.all([bb.sdk.projects.list(), bb.sdk.hosts.list()]);
      return {
        projects: projects.map((p) => ({
          id: p.id,
          name: p.name,
          sources: p.sources.map((s) => {
            const machine = hosts.find((h) => h.id === s.hostId);
            return {
              id: s.id,
              hostId: s.hostId,
              rootPath: s.path,
              hostName: machine?.name ?? s.hostId,
              connected: machine?.status === "connected",
              isDefault: s.isDefault,
            };
          }),
        })),
      };
    },
    async documentFiles(source: DocumentSource & { query?: string }) {
      await resolve(source);
      const roots = [".agents/skills", ".bb/skills", ".claude/skills", ".codex/skills"];
      // A project's root instruction files are always listed, so a missing one can be created.
      const rootFiles = ["AGENTS.md", "CLAUDE.md", ".bb/AGENTS.md"];
      const query = source.query?.toLowerCase();
      const matches = (path: string) => !query || path.toLowerCase().includes(query);
      const matchingRoots = rootFiles.filter(matches);
      const files = new Set<string>(matchingRoots);
      const missingFiles = new Set<string>();
      const warnings: string[] = [];
      let truncated = false;
      // Each root is independent: a missing/unreadable root cannot hide the others.
      await Promise.all([
        ...matchingRoots.map(async (path) => {
          try {
            if (!(await inspect(source, path)).exists) missingFiles.add(path);
          } catch {
            // Unknown existence: list the file as present rather than guess.
          }
        }),
        ...roots.map(async (root) => {
          try {
            const inspected = await inspect(source, root);
            if (!inspected.exists) return;
            const listing = await bb.sdk.files.listPaths({
              hostId: source.hostId,
              path: posix.join(inspected.rootPath, root),
              includeFiles: true,
              includeDirectories: false,
              query: relativeDocumentQuery(root, source.query),
              limit: 2000,
              signal: AbortSignal.timeout(15_000),
            });
            truncated ||= listing.truncated;
            for (const entry of listing.paths) {
              const path = `${root}/${entry.path}`;
              if (matches(path) && documentBoundary(path) !== null) files.add(path);
            }
          } catch (error) {
            if (!missing(error))
              warnings.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),
      ]);
      const listed = [...files].sort();
      return {
        files: listed,
        missing: listed.filter((p) => missingFiles.has(p)),
        truncated,
        warnings,
      };
    },
    async readDocument(file: DocumentFile) {
      const target = await fileTarget(file, true);
      if (!target.inspected.exists) return { content: "", sha256: null, readOnly: null };
      const read = await bb.sdk.files.read({
        hostId: file.hostId,
        path: target.path,
        rootPath: target.rootPath,
        signal: AbortSignal.timeout(15_000),
      });
      if (read.contentEncoding !== "utf8") throw new Error("This is not a UTF-8 text file.");
      if (read.sizeBytes > MAX_TEXT_BYTES)
        throw new Error("This file is larger than the 1 MiB editor limit.");
      const readOnly = target.inspected.linked
        ? `Linked to ${target.inspected.resolvedPath}. Edit that authored source instead.`
        : read.content.trimStart().startsWith("<!-- generated by")
          ? "Generated file. Edit its authored source instead."
          : null;
      return { content: read.content, sha256: read.sha256, readOnly };
    },
    async saveDocument(file: DocumentFile & { content: string; expectedSha256: string | null }) {
      if (Buffer.byteLength(file.content, "utf8") > MAX_TEXT_BYTES)
        throw new Error("This file is larger than the 1 MiB editor limit.");
      const target = await fileTarget(file);
      if (target.inspected.exists) {
        const current = await bb.sdk.files.read({
          hostId: file.hostId,
          path: target.path,
          rootPath: target.rootPath,
          signal: AbortSignal.timeout(15_000),
        });
        if (
          current.contentEncoding === "utf8" &&
          current.content.trimStart().startsWith("<!-- generated by")
        )
          throw new Error("Generated file. Edit its authored source instead.");
      }
      if (!target.inspected.exists)
        await bb.sdk.files.mkdir({
          hostId: file.hostId,
          path: target.rootPath,
          rootPath: target.inspected.rootPath,
          recursive: true,
        });
      await resolve(file);
      const result = await bb.sdk.files.write({
        hostId: file.hostId,
        path: target.path,
        rootPath: target.rootPath,
        content: file.content,
        expectedSha256: file.expectedSha256,
        createParents: true,
      });
      return result.outcome === "written"
        ? { outcome: "written" as const, sha256: result.sha256 }
        : { outcome: "conflict" as const };
    },
  };
}
