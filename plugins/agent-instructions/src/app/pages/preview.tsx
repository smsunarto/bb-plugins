import { experimental_Icon as Icon, Markdown } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { cn } from "../../../lib/utils.ts";
import type { DocumentMetadata } from "../../documents/model.ts";
import type { Preview, PreviewItem, PreviewSection } from "../../preview/preview.ts";
import type { Conditions, Unread } from "../../shared/rules.ts";
import type { Targets } from "../../shared/targets.ts";
import { AgentIcon, machineIcon, ReadBy, type ModelEntry } from "../chips.tsx";
import { messageOf, useModels, useSources, useTargets } from "../data.ts";
import { Hint } from "../hint.tsx";
import { ICON } from "../icons.tsx";
import { Act, Failed, PageLink, Pick, SCROLL, TextSkeleton, Toolbar, TOUCH } from "../page.tsx";
import { documentSource, parseRoute, type Route } from "../routes.ts";
import { useRpcQuery } from "../rpc.ts";

/** Whose view to show. Null means the first one bb lists, or no project, or any model. */
export interface Choice {
  provider: string | null;
  hostId: string | null;
  projectId: string | null;
  model: string | null;
}

const STORE = "agent-instructions:preview";
const NOBODY: Choice = { provider: null, hostId: null, projectId: null, model: null };
let choice: Choice = (() => {
  try {
    return { ...NOBODY, ...(JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Choice>) };
  } catch {
    return NOBODY;
  }
})();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function setChoice(next: Partial<Choice>): void {
  choice = { ...choice, ...next };
  try {
    localStorage.setItem(STORE, JSON.stringify(choice));
  } catch {
    // Private browsing keeps the choice for this visit only.
  }
  for (const listener of listeners) listener();
}

/** Picks someone a rule is for, so its Preview shows it being read. */
export function previewFor(when: Conditions): void {
  const keep = (current: string | null, allowed: readonly string[]) =>
    allowed.length === 0 || (current !== null && allowed.includes(current)) ? current : allowed[0]!;
  setChoice({
    provider: keep(choice.provider, when.providers),
    hostId: keep(choice.hostId, when.hosts),
    projectId: keep(choice.projectId, when.projects),
    model: keep(choice.model, when.models),
  });
}

/** The choice with everything that no longer exists replaced by what does. */
export function settle(
  wanted: Choice,
  targets: Targets,
  projects: DocumentMetadata["projects"],
): { provider: string; hostId: string; projectId: string | null; model: string | null } | null {
  const provider =
    targets.providers.find(({ id }) => id === wanted.provider) ?? targets.providers[0];
  const host =
    targets.hosts.find(({ id }) => id === wanted.hostId) ??
    targets.hosts.find(({ connected }) => connected) ??
    targets.hosts[0];
  if (provider === undefined || host === undefined) return null;
  const project = projects.find(
    ({ id, sources }) => id === wanted.projectId && sources.some((s) => s.hostId === host.id),
  );
  return {
    provider: provider.id,
    hostId: host.id,
    projectId: project?.id ?? null,
    model: wanted.model,
  };
}

const WHY: Record<Unread, string> = {
  off: "Turned off",
  empty: "Has no text",
  host: "For other machines",
  provider: "For other agents",
  model: "For some models",
  project: "For other projects",
};

const NONE = "none";
const count = (value: number) => value.toLocaleString("en-US");
const toRoute = (subPath: string): Route =>
  parseRoute(subPath.split("/").map(encodeURIComponent).join("/"));

export function PreviewPage() {
  const targets = useTargets();
  const sources = useSources();
  const compact = useIsCompactViewport();
  const wanted = useSyncExternalStore(subscribe, () => choice);
  const projects = sources.data?.projects ?? [];
  const chosen = targets.data === undefined ? null : settle(wanted, targets.data, projects);
  const provider = targets.data?.providers.filter(({ id }) => id === chosen?.provider) ?? [];
  const { models, families } = useModels(provider);
  const model =
    models.some(({ id }) => id === chosen?.model) || families.includes(chosen?.model ?? "")
      ? (chosen?.model ?? null)
      : null;
  const project = projects.find(({ id }) => id === chosen?.projectId);
  const checkout = project?.sources.find(({ hostId }) => hostId === chosen?.hostId);
  const preview = useRpcQuery(
    "preview",
    {
      provider: chosen?.provider ?? NONE,
      hostId: chosen?.hostId ?? NONE,
      // A family stands for its newest model, which is what the rule's own match looks at.
      model: families.includes(model ?? "") ? (newest(models, model!) ?? null) : model,
      source:
        project === undefined || checkout === undefined
          ? null
          : documentSource(project.id, checkout),
    },
    // Changing one picker keeps the last text until the new one is ready.
    { enabled: chosen !== null && sources.data !== undefined, placeholderData: (last) => last },
  );
  // One that is being read again is not a failure any more.
  const failed = [targets, sources, preview].filter(
    ({ isError, isFetching }) => isError && !isFetching,
  );
  const error = failed[0]?.error ?? null;
  const shown = useMemo(() => named(preview.data, project?.name), [preview.data, project?.name]);

  return (
    <>
      <Toolbar>
        {chosen === null || targets.data === undefined ? (
          // Four pickers, as below, unless what they list could not be read.
          !targets.isError &&
          ["agent", "machine", "project", "model"].map((picker) => (
            <Skeleton key={picker} className="h-8 w-36 max-md:h-11" />
          ))
        ) : (
          <>
            <Pick
              label="Agent"
              value={chosen.provider}
              onChange={(next) => setChoice({ provider: next, model: null })}
              options={targets.data.providers.map(({ id, name }) => ({
                value: id,
                label: name,
                icon: <AgentIcon id={id} />,
              }))}
            />
            <Pick
              label="Machine"
              value={chosen.hostId}
              onChange={(next) => setChoice({ hostId: next })}
              options={targets.data.hosts.map((host) => ({
                value: host.id,
                label: host.name,
                icon: <Icon name={machineIcon(host)} className="size-3.5" aria-hidden />,
                ...(host.connected ? {} : { note: "Offline" }),
              }))}
            />
            {sources.data === undefined ? (
              sources.isPending && <Skeleton className="h-8 w-36 max-md:h-11" />
            ) : (
              <Pick
                label="Project"
                value={chosen.projectId ?? NONE}
                quiet={chosen.projectId === null}
                onChange={(next) => setChoice({ projectId: next === NONE ? null : next })}
                options={[
                  { value: NONE, label: "No project" },
                  ...projects
                    .filter((entry) => entry.sources.some(({ hostId }) => hostId === chosen.hostId))
                    .map(({ id, name }) => ({
                      value: id,
                      label: name,
                      icon: <Icon name={ICON.project} className="size-3.5" aria-hidden />,
                    })),
                ]}
              />
            )}
            <Pick
              label="Model"
              value={model ?? NONE}
              quiet={model === null}
              onChange={(next) => setChoice({ model: next === NONE ? null : next })}
              options={[
                { value: NONE, label: "Any model" },
                ...models.map(({ id, name }) => ({ value: id, label: name })),
              ]}
            />
            <span className="flex-1 max-md:hidden" />
            <CopyAll preview={preview.data} className="max-md:hidden" />
            <CopyAll preview={preview.data} iconOnly className="ml-auto md:hidden" />
          </>
        )}
      </Toolbar>
      {error !== null && (
        <div className="px-5 pb-3 max-md:px-4">
          <Failed
            error={messageOf(error)}
            retry={() => failed.forEach((read) => void read.refetch())}
          />
        </div>
      )}
      {shown === undefined ? (
        error === null && (
          <div className="border-t border-border p-6">
            <TextSkeleton />
          </div>
        )
      ) : compact ? (
        <Folded preview={shown} targets={targets.data} models={models} />
      ) : (
        <Document
          preview={shown}
          targets={targets.data}
          models={models}
          stale={preview.isPlaceholderData}
        />
      )}
    </>
  );
}

/** The project's own files carry its name, so they don't read as the global ones. */
const named = (preview: Preview | undefined, project: string | undefined): Preview | undefined =>
  preview === undefined || project === undefined
    ? preview
    : {
        ...preview,
        sections: preview.sections.map((section) =>
          section.items.some(({ subPath }) => subPath?.startsWith("projects/") === true)
            ? { ...section, title: `${project} / ${section.title}` }
            : section,
        ),
      };

const newest = (models: readonly ModelEntry[], family: string): string | undefined =>
  models.find(({ id }) =>
    id
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .includes(family),
  )?.id;

/** The whole text as the agent gets it, sections in order. */
export const allText = ({ sections }: Preview): string =>
  sections
    .map(({ raw }) => raw)
    .filter((raw) => raw !== "")
    .join("\n\n");

export function CopyAll({
  preview,
  className,
  iconOnly = false,
}: {
  preview: Preview | undefined;
  className?: string;
  iconOnly?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Act
      icon={copied ? "Check" : "Copy"}
      disabled={preview === undefined}
      className={className}
      variant={iconOnly ? "ghost" : "outline"}
      aria-label="Copy all"
      onClick={() => {
        if (preview === undefined) return;
        void navigator.clipboard.writeText(allText(preview)).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1_500);
          return undefined;
        });
      }}
    >
      {iconOnly ? null : copied ? "Copied" : "Copy all"}
    </Act>
  );
}

interface View {
  preview: Preview;
  targets: Targets | undefined;
  models: readonly ModelEntry[];
}

/** The outline row a part belongs to. Text without a name of its own belongs to its section's row. */
const anchor = (section: PreviewSection, item?: PreviewItem) =>
  item === undefined || item.name === null ? section.id : `${section.id}\0${item.id}`;

/** Where a click puts the top of its part: `scroll-mt-4`, or `scroll-mt-2` for an item. */
const TOP = 16;

/**
 * Keeps the text and the outline on the same part. That is the part a click brought to the top,
 * until the reader scrolls, and then the first one still showing below `TOP`.
 */
function useOutline(preview: Preview) {
  const outline = useRef<HTMLElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  /** The clicked part, with the scroll and the layout it was left at. */
  const held = useRef<{ part: HTMLElement; scroll: number; layout: string } | null>(null);

  const parts = () => [...text.current!.querySelectorAll<HTMLElement>("[data-part]")];
  const layoutOf = (part: HTMLElement) =>
    `${part.offsetTop} ${text.current!.clientWidth} ${text.current!.clientHeight}`;
  const bring = (part: HTMLElement) => {
    part.scrollIntoView({ block: "start" });
    held.current = { part, scroll: text.current!.scrollTop, layout: layoutOf(part) };
  };
  const atTop = () => {
    const line = text.current!.getBoundingClientRect().top + TOP;
    const all = parts();
    return all.find((part) => part.getBoundingClientRect().bottom > line) ?? all.at(-1);
  };
  const reveal = (key: string) => {
    const list = outline.current!;
    const row = [...list.querySelectorAll("button")].find(({ dataset }) => dataset["row"] === key);
    // A narrow pane hides the outline.
    if (row === undefined || list.clientHeight === 0) return;
    const view = list.getBoundingClientRect();
    const { top, bottom } = row.getBoundingClientRect();
    if (top < view.top + TOP) list.scrollTop -= view.top + TOP - top;
    else if (bottom > view.bottom - TOP) list.scrollTop += bottom - view.bottom + TOP;
  };
  /** Puts both sides back on the part after anything but a click moved them. */
  const settle = () => {
    if (held.current?.part.isConnected === true) bring(held.current.part);
    else held.current = null;
    const key = (held.current?.part ?? atTop())?.dataset["part"];
    if (key === undefined) return;
    setActive(key);
    reveal(key);
  };

  const show = (key: string) => {
    const part = parts().find(({ dataset }) => dataset["part"] === key);
    if (part === undefined) return;
    setActive(key);
    // The row stays where it is, under the pointer.
    bring(part);
  };
  const onScroll = () => {
    const { part, scroll, layout } = held.current ?? {};
    if (part !== undefined) {
      // The click's own scroll.
      if (Math.abs(text.current!.scrollTop - scroll!) <= 1) return;
      // In a new layout the browser moved the text, otherwise the reader did.
      if (layoutOf(part) === layout) held.current = null;
    }
    settle();
  };

  // Runs once at the start, then on new text, on text that arrives late and on a new size.
  useEffect(() => {
    const pane = text.current;
    // Test DOMs have no ResizeObserver; every browser bb supports does.
    if (pane === null || typeof ResizeObserver === "undefined") return;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- new text has new parts; the rest reads only refs.
    const observer = new ResizeObserver(() => settle());
    observer.observe(pane);
    observer.observe(pane.firstElementChild!);
    return () => observer.disconnect();
  }, [preview]);

  return { outline, text, active, show, onScroll };
}

/** Room from the start of the last part with a row, so that a click can bring it to the top too. */
const EndRoom = () => (
  <div
    aria-hidden
    className="pointer-events-none absolute h-[calc(100%-0.5rem)] w-px @max-2xl:hidden"
  />
);

/** A wide screen: the outline on the left, the text itself on the right. */
function Document({ preview, targets, models, stale }: View & { stale: boolean }) {
  const { outline, text, active, show, onScroll } = useOutline(preview);
  const lastSection = preview.sections.at(-1);
  const lastWithRow = lastSection?.items.findLast(({ name }) => name !== null) ?? lastSection;
  return (
    <div className="@container flex min-h-0 flex-1 border-t border-border">
      <nav
        ref={outline}
        aria-label="Parts"
        className={cn(
          "w-[16.75rem] shrink-0 border-r border-border px-2.5 py-4 @max-2xl:hidden",
          SCROLL,
        )}
      >
        {preview.sections.map((section) => (
          <div key={section.id} className="pb-1">
            <OutlineRow
              strong
              label={section.title}
              end={section.raw === "" ? "" : count(section.raw.length)}
              row={anchor(section)}
              current={active === anchor(section)}
              onClick={() => show(anchor(section))}
            />
            {section.items
              .filter(({ name }) => name !== null)
              .map((item) => (
                <OutlineRow
                  key={item.id}
                  label={item.name!}
                  row={anchor(section, item)}
                  current={active === anchor(section, item)}
                  onClick={() => show(anchor(section, item))}
                />
              ))}
          </div>
        ))}
        {preview.notRead.length > 0 && (
          <div className="mx-2.5 mt-2 border-t border-border pt-2">
            <p className="flex min-h-7 items-center text-xs font-medium text-muted-foreground">
              Not read
            </p>
            {preview.notRead.map(({ id, name, subPath, why }) => (
              <Hint key={id} label={WHY[why]}>
                <PageLink
                  route={toRoute(subPath)}
                  className="-mx-2.5 flex min-h-7 items-center rounded-md px-2.5 pl-5.5 text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <span className="truncate">{name}</span>
                </PageLink>
              </Hint>
            ))}
          </div>
        )}
      </nav>
      <div
        ref={text}
        onScroll={onScroll}
        aria-busy={stale}
        className={cn(
          "relative min-w-0 flex-1 px-10 pt-4 pb-10 @max-2xl:px-5",
          SCROLL,
          stale && "opacity-60",
        )}
      >
        <div className="mx-auto flex max-w-[46rem] flex-col">
          {preview.sections.map((section, index) => (
            <section
              key={section.id}
              aria-label={section.title}
              className={cn("pt-3 pb-6", index > 0 && "border-t border-border pt-5")}
            >
              {section === lastWithRow && <EndRoom />}
              <h2
                data-part={anchor(section)}
                title={section.title}
                className="scroll-mt-4 truncate pb-1 text-2xl leading-8 font-semibold tracking-tight"
              >
                {section.title}
              </h2>
              {section.items.map((item) => (
                <Fragment key={item.id}>
                  {item === lastWithRow && <EndRoom />}
                  <Part
                    part={anchor(section, item)}
                    item={item}
                    active={active === anchor(section, item)}
                    chips={
                      item.when !== null &&
                      scoped(item.when) && (
                        <ReadBy when={item.when} targets={targets} models={models} />
                      )
                    }
                  />
                </Fragment>
              ))}
              {section.note !== null && (
                <p className="pt-3 text-muted-foreground">{section.note}</p>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

const scoped = (when: Conditions) => Object.values(when).some((list) => list.length > 0);

function OutlineRow({
  label,
  end,
  strong = false,
  row,
  current,
  onClick,
}: {
  label: string;
  end?: string;
  strong?: boolean;
  row: string;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-row={row}
      onClick={onClick}
      aria-current={current ? "location" : undefined}
      className={cn(
        "flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
        strong ? "font-semibold" : "pl-5.5 text-muted-foreground",
        current && "bg-state-active text-foreground hover:bg-state-active",
      )}
    >
      <span className="min-w-0 flex-1 truncate" title={label}>
        {label}
      </span>
      {end !== undefined && (
        <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
          {end}
        </span>
      )}
    </button>
  );
}

/** One rule or one heading's text, with a way to its page. */
function Part({
  part,
  item,
  active,
  chips,
}: {
  part: string;
  item: PreviewItem;
  active: boolean;
  chips: ReactNode;
}) {
  return (
    <div
      data-part={part}
      className={cn(
        "group/part relative -mx-3.5 scroll-mt-2 rounded-lg px-3.5 py-2 hover:bg-state-hover",
        active && "bg-muted/50",
      )}
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2.5">
        {item.name !== null && (
          <h3 className="min-w-0 truncate text-[15px] font-semibold" title={item.name}>
            {item.name}
          </h3>
        )}
        {chips}
        {item.subPath !== null && (
          <PageLink
            route={toRoute(item.subPath)}
            label={`Open ${item.name ?? "this text"}`}
            className={cn(
              "ml-auto flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-sm font-medium opacity-0 group-hover/part:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
              active && "opacity-100",
            )}
          >
            <Icon name="ExternalLink" className="size-3.5" aria-hidden />
            Open
          </PageLink>
        )}
      </div>
      {item.text !== "" && <Markdown content={item.text} className="ai-part min-w-0" />}
    </div>
  );
}

/** A phone: the same parts, folded away until tapped. */
function Folded({ preview, targets, models }: View) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set(["rules"]));
  const toggle = (key: string) =>
    setOpen((now) => {
      const next = new Set(now);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return (
    <div className={cn("min-h-0 flex-1 border-t border-border pb-10", SCROLL)}>
      {preview.sections.map((section) => {
        const shown = open.has(section.id);
        return (
          <section key={section.id} className="border-b border-border">
            <FoldRow
              strong
              label={section.title}
              open={shown}
              onClick={() => toggle(section.id)}
              end={
                section.raw !== "" && (
                  <span className="text-muted-foreground tabular-nums">
                    {count(section.raw.length)}
                  </span>
                )
              }
            />
            {shown &&
              section.items.map((item) => {
                const key = anchor(section, item);
                return item.name === null ? (
                  <div key={key} className="px-4 pb-3 pl-9">
                    <Markdown content={item.text} />
                  </div>
                ) : (
                  <div key={key} className={cn(open.has(key) && "bg-muted/50")}>
                    <FoldRow
                      label={item.name}
                      open={open.has(key)}
                      onClick={() => toggle(key)}
                      end={
                        item.when !== null &&
                        scoped(item.when) && (
                          <ReadBy when={item.when} targets={targets} models={models} max={1} />
                        )
                      }
                    />
                    {open.has(key) && (
                      <div className="flex flex-col items-start gap-2 px-4 pb-3 pl-9">
                        <Markdown content={item.text} className="min-w-0 max-w-full" />
                        {item.subPath !== null && (
                          <PageLink
                            route={toRoute(item.subPath)}
                            className={cn(
                              "flex items-center gap-1.5 rounded-md border border-border px-3.5 font-medium",
                              TOUCH,
                            )}
                          >
                            <Icon name="ExternalLink" className="size-3.5" aria-hidden />
                            Open
                          </PageLink>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            {shown && section.note !== null && (
              <p className="px-4 pb-3 pl-9 text-muted-foreground">{section.note}</p>
            )}
          </section>
        );
      })}
      {preview.notRead.length > 0 && (
        <section>
          <FoldRow
            strong
            label="Not read"
            open={open.has("not-read")}
            onClick={() => toggle("not-read")}
          />
          {open.has("not-read") &&
            preview.notRead.map(({ id, name, subPath, why }) => (
              <PageLink
                key={id}
                route={toRoute(subPath)}
                className="flex min-h-11 items-center gap-3 px-4 pl-9"
              >
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{WHY[why]}</span>
              </PageLink>
            ))}
        </section>
      )}
    </div>
  );
}

function FoldRow({
  label,
  open,
  strong = false,
  end,
  onClick,
}: {
  label: string;
  open: boolean;
  strong?: boolean;
  end?: ReactNode;
  onClick: () => void;
}) {
  return (
    <div className="relative flex min-h-11 items-center gap-3 px-4">
      <button
        type="button"
        aria-expanded={open}
        aria-label={label}
        onClick={onClick}
        className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {strong ? (
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          className="size-3 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : (
        <span className="w-3 shrink-0" />
      )}
      <span className={cn("min-w-0 flex-1 truncate", strong && "text-base font-semibold")}>
        {label}
      </span>
      {end}
    </div>
  );
}
