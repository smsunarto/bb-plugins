import { useQueryClient } from "@tanstack/react-query";
import { Textarea } from "@bb-plugins/ui/textarea";
import { useMemo, useState } from "react";
import type { CatalogChange, CatalogListing } from "../../contract/catalog.ts";
import { IconChip, Universal } from "../chips.tsx";
import { messageOf, refusalOf, useCatalog, useCatalogChange, useShadows } from "../data.ts";
import { EditorFrame, useEditing, type SaveOutcome, type Stored } from "../editing.tsx";
import { readField, splitFrontmatter, writeField } from "../frontmatter.ts";
import { ICON } from "../icons.tsx";
import { skillLink } from "../links.ts";
import { Lines, LineSkeletons, sizeOf } from "../list.tsx";
import { NewSkillDialog } from "../dialogs.tsx";
import {
  AddButton,
  Banner,
  Column,
  Failed,
  Heading,
  ItemSkeleton,
  Missing,
  Pick,
  Search,
  Toolbar,
} from "../page.tsx";
import { subPathOf, type Route } from "../routes.ts";
import { queryKey, useRpcQuery } from "../rpc.ts";
import { SkillFiles } from "../skill-files.tsx";
import { isMarkdown, TextBody, useSourceMode } from "../text.tsx";

type Skill = CatalogListing["skills"][number];
type Target = { doc: string } | { skill: string; path: string };

const NOT_TEXT = "This file is not text, so it can't be edited here.";

/** One file of the global folder: its text, and the change that saves it. */
function useCatalogText(
  page: string,
  label: string,
  target: Target,
  change: (text: string, sha: string | null) => CatalogChange,
) {
  const client = useQueryClient();
  const file = useRpcQuery("catalogFile", target);
  const catalogChange = useCatalogChange();
  const data = file.data;
  const stored = useMemo<Stored<string> | undefined>(
    () =>
      data === undefined ? undefined : { value: data.content ?? "", exists: data.sha256 !== null },
    [data],
  );
  const save = async (text: string): Promise<SaveOutcome<string>> => {
    const send = (sha: string | null) => catalogChange.mutateAsync(change(text, sha));
    let result = await send(data?.sha256 ?? null);
    if (result.outcome === "conflict") {
      // The file's settings may have changed, such as its switch, with the same text inside.
      const now = await file.refetch();
      if (now.data === undefined || now.data.content !== data?.content || now.data.sha256 === null)
        return { outcome: "conflict" };
      result = await send(now.data.sha256);
    }
    const error = refusalOf(result);
    if (result.outcome === "conflict") return { outcome: "conflict" };
    if (error !== null || result.outcome !== "saved")
      return { outcome: "error", error: error ?? "Not saved." };
    const written = await file.refetch();
    const value = written.data?.content ?? text;
    if (written.data === undefined)
      client.setQueryData(queryKey("catalogFile", target), {
        ...data,
        content: text,
        sha256: result.sha256 ?? null,
      });
    return { outcome: "saved", value };
  };
  const editing = useEditing({
    page,
    label,
    stored,
    same: (a: string, b: string) => a === b,
    save,
  });
  return { file, editing, isText: data === undefined || data.content !== null };
}

const Loading = ({ error, retry }: { error: Error | null; retry: () => void }) =>
  error === null ? (
    <ItemSkeleton />
  ) : (
    <Column>
      <Failed error={messageOf(error)} retry={retry} />
    </Column>
  );

const readOnlyNotice = (readOnly: boolean) =>
  readOnly && (
    <Banner tone="warning">
      <p>Nothing can be saved right now. Needs attention says why.</p>
    </Banner>
  );

export function DocPage({ id }: { id: string }) {
  const catalog = useCatalog();
  const doc = catalog.data?.docs.find((entry) => entry.id === id);
  const title =
    catalog.data === undefined || catalog.data.docs.length === 1
      ? "Global AGENTS.md"
      : (doc?.name ?? id);
  const page = subPathOf({ page: "doc", id });
  const { file, editing } = useCatalogText(page, title, { doc: id }, (body, sha) => ({
    op: "saveDoc",
    id,
    body,
    expectedSha256: sha ?? "",
  }));
  if (catalog.data !== undefined && doc === undefined && !editing.dirty)
    return <Missing list={catalog}>This file was deleted. Recently deleted still has it.</Missing>;
  // The list names the file and its neighbours, so it comes with the text.
  if (editing.value === undefined || catalog.isPending)
    return <Loading error={file.error} retry={() => void file.refetch()} />;
  const readOnly = catalog.data?.readOnly === true;
  return (
    <EditorFrame
      editing={editing}
      path={`${title.replace(/\.md$/, "")}.md`}
      text={String}
      notice={readOnlyNotice(readOnly)}
    >
      <Heading title={title}>
        <Universal named />
      </Heading>
      <TextBody
        id={page}
        label={title}
        value={editing.value}
        onChange={editing.set}
        onSave={editing.save}
        linkTo={(href) => skillLink(catalog.data, "AGENTS.md", href)}
        readOnly={readOnly}
        placeholder="What should every agent know?"
      />
    </EditorFrame>
  );
}

const STATES = [
  { value: "any", label: "Any state" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

/** Why a skill does not reach agents as it should, or undefined when it does. */
export function troubleWith(
  { name, enabled }: Pick<Skill, "name" | "enabled">,
  published: CatalogListing["published"],
  shadows: readonly { name: string; owner: string }[],
): string | undefined {
  if (!enabled) return undefined;
  const failed = published?.ok
    ? published.report.failed.find((entry) => entry.name === name)
    : undefined;
  if (failed !== undefined) return failed.error;
  if (published?.ok && published.report.conflicts.includes(`skills/${name}`))
    return "Another skill with this name is already in bb's own folder";
  const owner = shadows.find((entry) => entry.name === name)?.owner;
  return owner === undefined ? undefined : `${owner} delivers a skill with the same name`;
}

export function SkillsPage() {
  const catalog = useCatalog();
  const shadows = useShadows().data;
  const change = useCatalogChange();
  const [query, setQuery] = useState("");
  const [state, setState] = useState("any");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wanted = query.trim().toLowerCase();
  const all = catalog.data?.skills ?? [];
  const shown = all.filter(
    ({ name, description, enabled }) =>
      `${name}\n${description}`.toLowerCase().includes(wanted) &&
      (state === "any" || enabled === (state === "on")),
  );
  const each = async (keys: string[], make: (skill: Skill) => CatalogChange) => {
    setError(null);
    for (const key of keys) {
      const skill = all.find(({ name }) => name === key);
      if (skill === undefined) continue;
      try {
        const refused = refusalOf(await change.mutateAsync(make(skill)));
        if (refused !== null) setError(refused);
      } catch (thrown) {
        setError(messageOf(thrown));
      }
    }
  };
  return (
    <>
      <Toolbar>
        <Search label="Search skills" value={query} onChange={setQuery} />
        <Pick
          label="State"
          className="max-md:hidden"
          value={state}
          onChange={setState}
          options={STATES}
        />
        <AddButton label="New" onClick={() => setAdding(true)} />
      </Toolbar>
      <NewSkillDialog open={adding} onClose={() => setAdding(false)} />
      {error !== null && (
        <div className="px-5 pb-3 max-md:px-4">
          <Failed error={error} />
        </div>
      )}
      {catalog.data === undefined ? (
        catalog.isError ? (
          <div className="px-5 max-md:px-4">
            <Failed error={catalog.error.message} retry={() => void catalog.refetch()} />
          </div>
        ) : (
          <LineSkeletons rows={16} />
        )
      ) : (
        <Lines
          icon={ICON.skill}
          noun="skill"
          disabled={catalog.data.readOnly === true}
          empty={all.length === 0 ? "No skills yet." : "No skill matches."}
          lines={shown.map((skill) => ({
            key: skill.name,
            name: skill.name,
            says: skill.description,
            route: { page: "skill", name: skill.name, path: "SKILL.md" },
            size: sizeOf(skill.files.find(({ path }) => path === "SKILL.md")?.size ?? 0),
            on: skill.enabled,
            warning: troubleWith(
              skill,
              catalog.data.published,
              shadows?.checked === true ? shadows.shadows : [],
            ),
          }))}
          onToggle={(keys, enabled) =>
            each(keys, ({ name }) => ({ op: "setSkillEnabled", name, enabled }))
          }
          onDelete={(keys) =>
            each(keys, ({ name, treeSha }) => ({
              op: "deleteSkill",
              name,
              expectedTreeSha: treeSha,
            }))
          }
        />
      )}
    </>
  );
}

export function SkillPage({ name, path }: { name: string; path: string }) {
  const catalog = useCatalog();
  const skill = catalog.data?.skills.find((entry) => entry.name === name);
  const page = subPathOf({ page: "skill", name, path });
  const { file, editing, isText } = useCatalogText(
    page,
    path,
    { skill: name, path },
    (content, expectedSha256) => ({ op: "saveFile", skill: name, path, content, expectedSha256 }),
  );
  if (catalog.data !== undefined && skill === undefined && !editing.dirty)
    return <Missing list={catalog}>This skill was deleted. Recently deleted still has it.</Missing>;
  // The list names the file and its neighbours, so it comes with the text.
  if (editing.value === undefined || catalog.isPending)
    return <Loading error={file.error} retry={() => void file.refetch()} />;
  const readOnly = catalog.data?.readOnly === true;
  return (
    <>
      <SkillFiles
        files={skill?.files.map((entry) => entry.path) ?? []}
        current={path}
        route={(next) => ({ page: "skill", name, path: next })}
      />
      <EditorFrame editing={editing} path={path} text={String} notice={readOnlyNotice(readOnly)}>
        <Heading title={path === "SKILL.md" ? name : path.split("/").at(-1)!}>
          {path === "SKILL.md" ? (
            <Universal named />
          ) : (
            <IconChip name={ICON.skill}>{name}</IconChip>
          )}
        </Heading>
        {isText ? (
          <SkillText
            page={page}
            path={path}
            value={editing.value}
            onChange={editing.set}
            onSave={editing.save}
            linkTo={(href) => skillLink(catalog.data, `skills/${name}/${path}`, href)}
            readOnly={readOnly}
          />
        ) : (
          <p className="text-muted-foreground">{NOT_TEXT}</p>
        )}
      </EditorFrame>
    </>
  );
}

/** A skill file: SKILL.md shows its description as text, and any other file as it is. */
export function SkillText({
  page,
  path,
  value,
  onChange,
  onSave,
  linkTo,
  readOnly,
}: {
  page: string;
  path: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  linkTo: (href: string) => Route | null | Promise<Route | null>;
  readOnly: boolean;
}) {
  const source = useSourceMode();
  const description = path.endsWith("SKILL.md") && !source ? readField(value, "description") : null;
  const text = { id: page, label: path, onSave, linkTo, readOnly };
  if (description === null)
    return <TextBody {...text} value={value} onChange={onChange} markdown={isMarkdown(path)} />;
  const { head, body } = splitFrontmatter(value);
  // The blank line after the frontmatter belongs to the file, not to the text shown.
  const gap = /^(?:[ \t]*\r?\n)*/.exec(body)![0];
  return (
    <>
      <Textarea
        aria-label="Description"
        value={description}
        readOnly={readOnly}
        rows={1}
        onChange={(event) =>
          onChange(writeField(value, "description", event.target.value.replace(/\s*\n\s*/g, " ")))
        }
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "s") {
            event.preventDefault();
            onSave();
          }
        }}
        className="min-h-0 resize-none rounded-none border-0 border-b border-border bg-background px-0 pt-0 pb-4 max-md:min-h-11 text-[15px] leading-6 text-muted-foreground shadow-none [field-sizing:content] focus-visible:text-foreground focus-visible:ring-0"
      />
      <TextBody
        {...text}
        value={body.slice(gap.length)}
        onChange={(next) => onChange(head + gap + next)}
      />
    </>
  );
}
