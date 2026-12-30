import { useSdk } from "@get-bb/plugin-sdk/app";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { cn } from "../../../lib/utils.ts";
import type { Plugin } from "../../prompts/shared/schema.ts";
import { messageOf, usePlugins } from "../data.ts";
import { EditorFrame, useEditing, type SaveOutcome, type Stored } from "../editing.tsx";
import { linkedPath } from "../links.ts";
import {
  Act,
  Banner,
  Column,
  Failed,
  Heading,
  ItemSkeleton,
  Missing,
  PageLink,
  TOUCH,
} from "../page.tsx";
import { noteTool, subPathOf, toolFiles, type Route } from "../routes.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";
import { SkillFiles } from "../skill-files.tsx";
import { TextBody } from "../text.tsx";
import { SkillText } from "./catalog.tsx";

const LOOK_AGAIN_MS = 15_000;

/** One of a plugin's files, or one of its tools: a description, and the note threads get. */
export function PluginPage({ route }: { route: Extract<Route, { page: "tool" | "plugin-file" }> }) {
  const plugins = usePlugins();
  const plugin = plugins.data?.plugins.find(({ id }) => id === route.pluginId);
  if (plugin === undefined) return <Missing list={plugins}>This plugin is not installed.</Missing>;
  const tool = route.page === "tool" ? route.tool : noteTool(route.path);
  const path = route.page === "tool" ? toolFiles(route.tool).description : route.path;
  const found = plugin.files.some((file) => file.path === path);
  if (!found && route.page === "plugin-file")
    return <Missing list={plugins}>{`${plugin.name} no longer has this file.`}</Missing>;
  if (!found && plugin.tools.find(({ name }) => name === tool)?.live == null)
    return <Missing list={plugins}>{`${plugin.name} has no description for ${tool}.`}</Missing>;
  if (!found) return <ToolInCode plugin={plugin} tool={tool!} />;
  return <PluginFile key={path} plugin={plugin} path={path} tool={tool} />;
}

/** A tool whose description is written in the plugin's code, so there is no file to edit. */
function ToolInCode({ plugin, tool }: { plugin: Plugin; tool: string }) {
  const live = plugin.tools.find(({ name }) => name === tool)?.live ?? "";
  return (
    <Column>
      <ToolHead plugin={plugin} tool={tool} note={false} />
      <Banner tone="plain" icon="Lock">
        <p>This text is written in the plugin's code.</p>
      </Banner>
      <TextBody
        id={tool}
        label={tool}
        value={live}
        readOnly
        onChange={() => {}}
        onSave={() => {}}
      />
    </Column>
  );
}

function ToolHead({ plugin, tool, note }: { plugin: Plugin; tool: string; note: boolean }) {
  const files = toolFiles(tool);
  const has = (path: string) => plugin.files.some((file) => file.path === path);
  const tab = (label: string, route: Route, current: boolean) => (
    <PageLink
      route={route}
      current={current}
      className={cn(
        "-mb-px flex h-9 items-center border-b-2 border-transparent text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground",
        TOUCH,
      )}
    >
      {label}
    </PageLink>
  );
  return (
    <>
      <Heading title={tool} />
      {has(files.note) && (
        <nav aria-label="Text" className="-mt-2 flex gap-5 border-b border-border">
          {tab("Description", { page: "tool", pluginId: plugin.id, tool }, !note)}
          {tab("Thread note", { page: "plugin-file", pluginId: plugin.id, path: files.note }, note)}
        </nav>
      )}
    </>
  );
}

function PluginFile({ plugin, path, tool }: { plugin: Plugin; path: string; tool: string | null }) {
  const client = useQueryClient();
  const sdk = useSdk();
  const target = { pluginId: plugin.id, path };
  const file = useRpcQuery("file", target, { refetchInterval: LOOK_AGAIN_MS });
  const saveFile = useRpcMutation("save");
  const [reloadError, setReloadError] = useState<string | null>(null);
  const note = tool !== null && path === toolFiles(tool).note;
  const route: Route =
    tool !== null && !note
      ? { page: "tool", pluginId: plugin.id, tool }
      : { page: "plugin-file", pluginId: plugin.id, path };
  const { data } = file;
  // The file ends with a newline the save adds back, so it is not part of the text shown.
  const kind = plugin.files.find((entry) => entry.path === path)?.kind;
  const trims = kind !== "reference";
  const stored = useMemo<Stored<string> | undefined>(
    () =>
      data === undefined
        ? undefined
        : { value: trims ? data.content.trim() : data.content, exists: true },
    [data, trims],
  );
  const save = async (content: string): Promise<SaveOutcome<string>> => {
    if (data === undefined) return { outcome: "conflict" };
    try {
      const saved = await saveFile.mutateAsync({ ...target, previous: data.content, content });
      setReloadError(saved.reloadError);
      client.setQueryData(queryKey("file", target), { ...data, content: saved.content });
      void client.invalidateQueries({ queryKey: queryKey("plugins") });
      return { outcome: "saved", value: trims ? saved.content.trim() : saved.content };
    } catch (error) {
      const now = await file.refetch();
      if (now.data !== undefined && now.data.content !== data.content)
        return { outcome: "conflict" };
      return { outcome: "error", error: messageOf(error) };
    }
  };
  const skill = /^skills\/([^/]+)\//.exec(path)?.[1];
  const title = tool ?? (path.endsWith("/SKILL.md") ? skill! : path.split("/").at(-1)!);
  const lostFrom = (text: string) =>
    (data?.placeholders ?? []).filter((name) => !new RegExp(`{{\\s*${name}\\s*}}`).test(text));
  const overBy = (text: string) =>
    data === undefined || data.maxChars === null ? 0 : text.trim().length - data.maxChars;
  const editing = useEditing({
    page: subPathOf(route),
    label: title,
    stored,
    same: (a: string, b: string) => a === b,
    save,
    allowed: (text) => lostFrom(text).length === 0 && overBy(text) <= 0,
  });
  const { value } = editing;
  const drift =
    tool !== null && !note && plugin.tools.find(({ name }) => name === tool)?.drift === true;
  const reload = async () => {
    try {
      await sdk.plugins.reload({ pluginId: plugin.id });
      setReloadError(null);
    } catch (error) {
      setReloadError(messageOf(error));
    }
    await client.invalidateQueries({ queryKey: queryKey("plugins") });
  };
  if (value === undefined || data === undefined)
    return file.isError ? (
      <Column>
        <Failed error={file.error.message} retry={() => void file.refetch()} />
      </Column>
    ) : (
      <ItemSkeleton />
    );
  const readOnly = plugin.readOnly;
  const lost = lostFrom(value);
  const over = overBy(value);
  const toFile = (next: string): Route => ({
    page: "plugin-file",
    pluginId: plugin.id,
    path: next,
  });
  const linkTo = (href: string): Route | null => {
    const to = linkedPath(path, href);
    if (!plugin.files.some((entry) => entry.path === to)) return null;
    // A tool's description has a page of its own, which keeps its unsaved text.
    const described = plugin.tools.find(({ name }) => toolFiles(name).description === to);
    return described ? { page: "tool", pluginId: plugin.id, tool: described.name } : toFile(to!);
  };
  const siblings =
    skill === undefined
      ? []
      : plugin.files
          .map((entry) => entry.path)
          .filter((entry) => entry.startsWith(`skills/${skill}/`));
  return (
    <>
      <SkillFiles files={siblings} current={path} route={toFile} />
      <EditorFrame
        editing={editing}
        path={path}
        text={(text) => `${text.trim()}\n`}
        notice={
          <>
            {readOnly !== null && (
              <Banner tone="plain" icon="Lock">
                <p className="min-w-0 break-words">{readOnly}</p>
              </Banner>
            )}
            {(reloadError !== null || (drift && !editing.dirty)) && (
              <Banner
                tone="warning"
                actions={
                  <Act icon="Repeat" onClick={() => void reload()}>
                    Reload {plugin.name}
                  </Act>
                }
              >
                <p className="min-w-0 break-words">
                  {reloadError === null
                    ? "Agents still get the last version, until the plugin reloads."
                    : `Saved, but ${plugin.name} did not reload. ${reloadError}`}
                </p>
              </Banner>
            )}
            {lost.length > 0 && (
              <Banner
                tone="warning"
                actions={
                  <Act
                    icon="ai/revert"
                    onClick={() =>
                      editing.set(
                        `${value.trimEnd()} ${lost.map((name) => `{{${name}}}`).join(" ")}`,
                      )
                    }
                  >
                    Put it back
                  </Act>
                }
              >
                <p className="min-w-0 break-words">
                  Missing {lost.map((name) => `{{${name}}}`).join(", ")}, which the plugin fills in.
                </p>
              </Banner>
            )}
            {over > 0 && (
              <Banner tone="warning">
                <p>
                  bb takes up to {data.maxChars!.toLocaleString("en-US")} characters here. This is{" "}
                  {over.toLocaleString("en-US")} over.
                </p>
              </Banner>
            )}
          </>
        }
      >
        {tool !== null ? (
          <ToolHead plugin={plugin} tool={tool} note={note} />
        ) : (
          <Heading title={title} />
        )}
        {kind === "skill" || kind === "reference" ? (
          <SkillText
            page={subPathOf(route)}
            path={path}
            value={value}
            onChange={editing.set}
            onSave={editing.save}
            linkTo={linkTo}
            readOnly={readOnly !== null}
          />
        ) : (
          <TextBody
            id={subPathOf(route)}
            label={title}
            value={value}
            placeholders={data.placeholders.length > 0}
            onChange={editing.set}
            onSave={editing.save}
            linkTo={linkTo}
            readOnly={readOnly !== null}
          />
        )}
      </EditorFrame>
    </>
  );
}
