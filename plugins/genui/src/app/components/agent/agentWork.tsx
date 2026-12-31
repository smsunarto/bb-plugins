// Local (bb-plugins): Agent components, what an agent reports about
// its own work, drawn from uistacks' AI-agent patterns and laid out like Linear's dense
// lists: one 36px line per row, 13px titles, 12px muted meta, a 14px status
// icon, and hover lightening the row (no press fill). Every label stays on one
// line and ends in "…". Agents, Retries and Waiting share the Project
// components' Panel frame; Handoff opens the reply, so it has none.
import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Icon } from "@bb-plugins/ui/icon";
import { Spinner } from "@bb-plugins/ui/spinner";
import { cn } from "@bb-plugins/ui/utils";
import {
  AGENT_LABEL,
  agentAttention,
  agentTally,
  childWaitsOnYou,
  formatSpan,
  HANDOFF_LABEL,
  raisedStatus,
  readAgents,
  readHandoff,
  readRetries,
  readWaiting,
  retriesHeadline,
  TRY_LABEL,
  WAIT_ICON,
  waitedSeconds,
  waitLabel,
  waitsOnYou,
  type AgentNode,
  type Keyed,
  type AgentStatus,
  type HandoffStatus,
  type Retries as RetriesShape,
  type TryStatus,
  type WaitItem,
} from "../../../core/components/agent/agent-work";
import { fieldsOf, isNode, listOf } from "../../../core/kit/fields";
import type { UiNode } from "../../../core/language/types";
import { RenderNode, RenderNodes } from "../../block/render";
import { HalfWrittenContext, isHalfWritten, OpenCallsContext } from "../../block/runtime";
import { nodes, optionalText, TONE_TEXT, type Props, type Tone } from "../../block/values";
import { ErrorLine, Prose as ReservedProse } from "../content/display";
import { ToolText } from "../dev/Findings";
import { Chevron, Disclosure } from "../kit/disclosure";
import { Panel } from "../kit/frame";
import { useVisible } from "../kit/live";
import { answerTexts } from "../inputs/button";
import { RISE, useEntrance, type Entrance } from "../kit/motion";

// ---------------------------------------------------------------------------
// Shared pieces

type Mark =
  | "done"
  | "failed"
  | "running"
  | "waiting"
  | "stopped"
  | "partial"
  | "skipped"
  | "blocked"
  | "begun";

interface MarkSpec {
  /** An icon's name, or the share of a ring to fill. */
  readonly icon: string | number;
  readonly tone: Tone;
  readonly label: string;
}

const MARK: Record<Mark, MarkSpec> = {
  done: { icon: "CircleCheck", tone: "good", label: "Done" },
  failed: { icon: "CircleX", tone: "bad", label: "Failed" },
  running: { icon: "Spinner", tone: "info", label: "Running" },
  waiting: { icon: "AlertCircle", tone: "warn", label: "Waiting" },
  stopped: { icon: "Unavailable", tone: "neutral", label: "Stopped" },
  partial: { icon: 0.5, tone: "warn", label: "Partly" },
  blocked: { icon: "Unavailable", tone: "bad", label: "Blocked" },
  /** Under way when the reply was written: still, unlike a running step. */
  begun: { icon: 0.25, tone: "info", label: "In progress" },
  skipped: { icon: "Minus", tone: "neutral", label: "Skipped" },
};

/** A ring filled clockwise from the top, as far as the work got. */
function Pie({ share, className }: { share: number; className: string }) {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={className}>
      <circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.25" />
      {/* A stroke as wide as its circle's diameter draws a wedge. */}
      <circle
        cx="7"
        cy="7"
        r="1.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="3.5"
        pathLength="1"
        strokeDasharray={`${share} 1`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

/** A 14px status icon (unless `className` sizes it): the only colour a row carries, always beside its words or with a label. */
function StatusIcon({
  mark,
  label,
  className,
}: {
  mark: Mark;
  label?: string;
  className?: string;
}) {
  const { icon, tone, label: named } = MARK[mark];
  const ink = cn(
    "size-3.5 shrink-0",
    tone === "neutral" ? "text-muted-foreground" : TONE_TEXT[tone],
    className,
  );
  return (
    <span className="inline-flex shrink-0">
      {mark === "running" ? (
        <Spinner className={ink} />
      ) : typeof icon === "number" ? (
        <Pie share={icon} className={ink} />
      ) : (
        <Icon name={icon} aria-hidden className={ink} />
      )}
      <span className="sr-only">{label ?? named}</span>
    </span>
  );
}

/** The Panel header's lead: icon, bold label, then quiet facts that end in "…" before they wrap. */
function Lead({ icon, label, children }: { icon: string; label: string; children?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
      <Icon name={icon} aria-hidden className="size-3.5 shrink-0" />
      <span className="max-w-[70%] shrink-0 truncate font-medium text-foreground">{label}</span>
      {children === undefined ? null : (
        <span className="min-w-0 shrink-[4] truncate tabular-nums">{children}</span>
      )}
    </span>
  );
}

/** One fact in a header or meta line, separated by a middle dot. */
function facts(parts: readonly (string | null | false | undefined)[]): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" · ");
}

/** A row's header line: hover lightens it, nothing fills on press. */
const ROW =
  "flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 max-md:min-h-11 transition-colors duration-150 group-hover:bg-state-hover group-hover:duration-0 motion-reduce:transition-none";
const TITLE = "min-w-0 truncate text-[13px] leading-5 text-foreground";
const META = "shrink-0 text-xs leading-5 tabular-nums text-muted-foreground";

function Row({ children }: { children: ReactNode }) {
  const rise = useEntrance<HTMLLIElement>(RISE);
  return (
    <li ref={rise} className="min-w-0 border-b border-border last:border-b-0">
      {children}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Handoff

/** The block enters as one, not row by row. */
const BLOCK: Entrance = { ...RISE, stagger: false };

const TRY_MARK: Record<TryStatus, Mark> = {
  done: "done",
  partial: "partial",
  in_progress: "running",
  failed: "failed",
  skipped: "skipped",
};
const HANDOFF_MARK: Record<HandoffStatus, Mark> = {
  done: "done",
  partial: "partial",
  blocked: "blocked",
  in_progress: "begun",
};

/** Without a last step still being written, which reads as done until its status arrives. Whatever follows the steps finishes it. */
function withoutOpenStep(props: Props): Props {
  if ([props.stopped, props.questions, props.actions].some((later) => later !== undefined))
    return props;
  const steps = listOf(props.tried);
  const last = fieldsOf(steps.at(-1));
  return last === null || optionalText(last.status) !== null
    ? props
    : { ...props, tried: steps.slice(0, -1) };
}

/**
 * Laid out like a Linear issue: a title line (status, what was asked, the main
 * action), then only what exists of the steps, where it stopped and what is
 * open. No frame, and no name for what the line itself says.
 */
export function Handoff({ props }: { props: Props }) {
  const halfWritten = useContext(HalfWrittenContext);
  const read = useMemo(
    () => readHandoff(halfWritten ? withoutOpenStep(props) : props),
    [props, halfWritten],
  );
  const rise = useEntrance<HTMLElement>(BLOCK);
  const openCalls = useContext(OpenCallsContext);
  if (!read.ok) return <ErrorLine message={read.error} />;
  const { asked, status, tried, stopped, questions } = read.value;
  // Without a status yet it would read as done; a Button takes its place once it says whether it is primary.
  const undecided = halfWritten && optionalText(props.status) === null;
  const actions = nodes(props.actions).filter((action) => !isHalfWritten(openCalls, action));
  // The one Button that opens or runs something goes on the title line. Buttons that
  // answer stay together at the end, under the question they answer.
  const main = actions.find(isMainAction);
  const others = actions.filter((action) => action !== main);
  const done = tried.filter((item) => item.status === "done").length;
  return (
    <section
      ref={rise}
      aria-label={undecided ? "Handoff" : `Handoff: ${HANDOFF_LABEL[status]}`}
      className="@container min-w-0 text-sm text-foreground"
    >
      <div className="grid min-w-0 grid-cols-1 items-center gap-x-4 @lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="flex min-h-8 min-w-0 items-center gap-2">
          {undecided ? (
            <span aria-hidden className="size-4 shrink-0" />
          ) : (
            <StatusIcon
              mark={HANDOFF_MARK[status]}
              label={HANDOFF_LABEL[status]}
              className="size-4"
            />
          )}
          <h3
            title={asked}
            className="m-0 min-w-0 truncate text-nowrap! text-[15px] leading-6 font-semibold tracking-[-0.01em] text-foreground"
          >
            <ToolText text={asked} />
          </h3>
          <span
            className={cn(
              "shrink-0 whitespace-nowrap text-xs leading-6 tabular-nums text-muted-foreground",
              undecided && "invisible",
            )}
          >
            {/* The icon has said it. */}
            <span
              aria-hidden
              className={cn("font-medium", TONE_TEXT[MARK[HANDOFF_MARK[status]].tone])}
            >
              {HANDOFF_LABEL[status]}
            </span>
            {status === "done" || tried.length === 0 ? null : (
              <span className="@max-md:hidden">{` · ${done} of ${tried.length} steps`}</span>
            )}
          </span>
        </div>
        {tried.length + questions.length === 0 && stopped === null ? null : (
          <div className="flex min-w-0 flex-col gap-3 pt-2 pl-6 @lg:col-span-2 @lg:row-start-2">
            {tried.length === 0 ? null : (
              <ul aria-label="Steps" className="m-0 flex min-w-0 list-none flex-col gap-1 p-0">
                {tried.map((item) => (
                  <li key={item.key} className="flex min-w-0 items-start gap-2">
                    <span className="mt-[3px] flex">
                      <StatusIcon mark={TRY_MARK[item.status]} label={TRY_LABEL[item.status]} />
                    </span>
                    <span className={SENTENCE}>
                      <ToolText text={item.text} />
                      {item.note === null ? null : (
                        <span className="text-muted-foreground"> — {item.note}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {stopped === null ? null : (
              <Part label="Where it stopped">
                <div className="min-w-0 [&_p]:text-[13px] [&_p]:leading-5">
                  <Prose text={stopped} />
                </div>
              </Part>
            )}
            {questions.length === 0 ? null : (
              <Part label={questions.length === 1 ? "Open question" : "Open questions"}>
                <ol className="m-0 flex min-w-0 list-none flex-col gap-1 p-0">
                  {questions.map((question, index) => (
                    <li key={question.key} className="flex min-w-0 items-start gap-2">
                      {questions.length === 1 ? null : (
                        <span className="w-3.5 shrink-0 text-center text-xs leading-5 tabular-nums text-muted-foreground">
                          {index + 1}
                        </span>
                      )}
                      <span className={SENTENCE}>
                        <ToolText text={question.text} />
                      </span>
                    </li>
                  ))}
                </ol>
              </Part>
            )}
          </div>
        )}
        {/* Beside the title where there is room; below what it follows where there isn't. */}
        {main === undefined ? null : (
          <div className={cn(ACTIONS, "pt-3 pl-6 @lg:col-start-2 @lg:row-start-1 @lg:p-0")}>
            <RenderNode node={main} />
          </div>
        )}
        {others.length === 0 ? null : (
          <div className={cn(ACTIONS, "pt-3 pl-6 @lg:col-span-2 @lg:row-start-3")}>
            <RenderNodes nodes={others} />
          </div>
        )}
      </div>
    </section>
  );
}

const SENTENCE = "min-w-0 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]";

/** On a coarse pointer each choice gets a 44px box, so wrapped rows' tap areas never overlap. */
const ACTIONS =
  "min-w-0 pointer-coarse:[&_[data-button-group]>div>div]:min-h-11 pointer-coarse:[&_[data-button-group]>div>div]:items-center";

/** The Button marked primary, when it does something rather than answer. */
function isMainAction(node: UiNode): boolean {
  return (
    node.type === "Button" &&
    node.props.variant === "primary" &&
    answerTexts(node.props).length === 0
  );
}

/** A quiet label over what it names. */
function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="m-0 truncate text-xs leading-5 font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

function Prose({ text }: { text: string }) {
  return (
    <ReservedProse
      content={text}
      className="min-w-0 text-[13px] leading-5 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
    />
  );
}

// ---------------------------------------------------------------------------
// Agents

const AGENT_MARK: Record<AgentStatus, Mark> = {
  done: "done",
  running: "running",
  failed: "failed",
  waiting: "waiting",
  stopped: "stopped",
};

export function Agents({ props }: { props: Props }) {
  const read = useMemo(() => readAgents(props.agents), [props.agents]);
  if (!read.ok) return <ErrorLine message={read.error} />;
  const agents = read.value;
  const tally = agentTally(agents);
  const back = tally.total - tally.running - tally.waiting;
  return (
    <Panel
      label={optionalText(props.title) ?? "Subagents"}
      header={
        <>
          <Lead icon="Workflow" label={optionalText(props.title) ?? "Subagents"}>
            {facts([
              `${back} of ${tally.total} back`,
              tally.running > 0 && `${tally.running} running`,
            ])}
          </Lead>
          {tally.failed + tally.waiting > 0 ? (
            <span
              className={cn(
                "mr-2 shrink-0 whitespace-nowrap font-medium tabular-nums",
                TONE_TEXT[tally.yours > 0 || tally.failed === 0 ? "warn" : "bad"],
              )}
            >
              {facts(agentAttention(tally))}
            </span>
          ) : null}
        </>
      }
    >
      <ul className="m-0 flex min-w-0 list-none flex-col p-0">
        {agents.map((agent) => (
          <Row key={agent.key}>
            <AgentLine agent={agent} depth={0} />
          </Row>
        ))}
      </ul>
    </Panel>
  );
}

function AgentLine({ agent, depth }: { agent: AgentNode; depth: number }) {
  const raised = raisedStatus(agent);
  const opens = agent.result !== null || agent.children.length > 0;
  // A failed or waiting agent opens on its own: its result is the thing to read.
  const [open, setOpen] = useState(raised === "failed" || raised === "waiting");
  const line = (
    <span className={ROW} style={{ paddingLeft: `${0.75 + depth * 1.25}rem` }}>
      <StatusIcon
        mark={AGENT_MARK[agent.status]}
        label={waitsOnYou(agent) ? "Needs you" : AGENT_LABEL[agent.status]}
      />
      <span className={cn(TITLE, "font-medium")} title={agent.name}>
        {agent.name}
      </span>
      {agent.type === null ? null : (
        <span className="min-w-0 shrink-[2] truncate font-mono text-[11px] leading-5 text-muted-foreground @max-md:hidden">
          {agent.type}
        </span>
      )}
      {raised !== agent.status ? (
        <span
          className={cn(
            "min-w-0 shrink-[3] truncate text-xs leading-5 font-medium",
            TONE_TEXT[MARK[AGENT_MARK[raised]].tone],
          )}
        >
          {raised === "waiting"
            ? childWaitsOnYou(agent)
              ? "child needs you"
              : "child waiting"
            : raised === "failed"
              ? "child failed"
              : "child running"}
        </span>
      ) : null}
      <span className="flex-1" />
      <span className={META}>
        {agent.steps === null ? null : (
          <span className="@max-md:hidden">
            {agent.steps} steps{agent.duration === null ? "" : " · "}
          </span>
        )}
        {formatSpan(agent.duration)}
      </span>
      {opens ? <Chevron open={open} /> : <span aria-hidden className="w-3.5 shrink-0" />}
    </span>
  );
  if (!opens) return <div className="group">{line}</div>;
  return (
    <Disclosure
      open={open}
      onToggle={() => setOpen(!open)}
      className="[&>div>button]:rounded-none"
      header={line}
    >
      {() => (
        <div className="flex min-w-0 flex-col">
          {agent.result === null ? null : (
            <div
              className="min-w-0 pb-2 pr-3 text-muted-foreground"
              style={{ paddingLeft: `${2.375 + depth * 1.25}rem` }}
            >
              <Prose text={agent.result} />
            </div>
          )}
          {agent.children.length === 0 ? null : (
            <ul className="m-0 flex min-w-0 list-none flex-col border-t border-border p-0">
              {agent.children.map((child) => (
                <Row key={child.key}>
                  <AgentLine agent={child} depth={depth + 1} />
                </Row>
              ))}
            </ul>
          )}
        </div>
      )}
    </Disclosure>
  );
}

// ---------------------------------------------------------------------------
// Retries

export function Retries({ props }: { props: Props }) {
  const read = useMemo(() => readRetries(props), [props]);
  if (!read.ok) return <ErrorLine message={read.error} />;
  return <RetriesView retries={read.value} />;
}

const OUTCOME_TONE = { passed: "good", failed: "bad", running: "info" } as const;

function RetriesView({ retries }: { retries: RetriesShape }) {
  const total = retries.attempts.reduce(
    (all, attempt) => all + (attempt.duration ?? 0) + (attempt.waited ?? 0),
    0,
  );
  const waits = retries.attempts.flatMap((attempt) =>
    attempt.waited === null ? [] : [attempt.waited],
  );
  const doubling =
    waits.length >= 2 &&
    waits.every((wait, index) => index === 0 || Math.abs(wait / waits[index - 1] - 2) < 0.26);
  return (
    <Panel
      label={retries.title ?? "Retries"}
      header={
        <>
          <Lead icon="Repeat" label={retries.title ?? "Retries"}>
            {facts([total > 0 && `${formatSpan(total)} total`, doubling && "backoff doubling"])}
          </Lead>
          <span
            className={cn(
              "mr-2 shrink-0 whitespace-nowrap font-medium",
              TONE_TEXT[OUTCOME_TONE[retries.outcome]],
            )}
          >
            {retriesHeadline(retries)}
          </span>
        </>
      }
    >
      {total <= 0 ? null : <RetryAxis attempts={retries.attempts} />}
      <ol className="m-0 flex min-w-0 list-none flex-col p-0">
        {retries.attempts.map((attempt, index) => (
          <Row key={attempt.key}>
            {attempt.waited === null ? null : (
              <p className="m-0 flex min-w-0 items-center gap-2 px-3 pt-1 text-xs leading-4 text-muted-foreground">
                <Icon name="TimeSchedule" aria-hidden className="size-3.5 shrink-0" />
                <span className="tabular-nums">waited {formatSpan(attempt.waited)}</span>
              </p>
            )}
            <div className="flex min-h-9 min-w-0 items-center gap-2 px-3 py-1.5">
              <StatusIcon mark={attempt.status === "passed" ? "done" : attempt.status} />
              <span className="shrink-0 text-[13px] leading-5 font-medium text-foreground">
                Try {index + 1}
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-[13px] leading-5",
                  attempt.error === null ? "text-muted-foreground" : "text-foreground",
                )}
                title={attempt.error ?? undefined}
              >
                {attempt.error ??
                  (attempt.status === "passed"
                    ? "Passed"
                    : attempt.status === "running"
                      ? "Running…"
                      : "")}
              </span>
              <span className={META}>{facts([attempt.at, formatSpan(attempt.duration)])}</span>
            </div>
          </Row>
        ))}
      </ol>
    </Panel>
  );
}

/**
 * Tries and waits on one time axis, purely proportional: a filled bar per
 * try and a dashed gap per wait, each as wide as its share of the run, 1px apart. A
 * short span may be thin; the list below gives exact times. Only the last
 * try keeps a 2px floor, so how the run ended always shows.
 */
function RetryAxis({ attempts }: { attempts: RetriesShape["attempts"] }) {
  const last = attempts.length - 1;
  // Each span's share of the run, so the weights sum to 1 and fill the axis
  // whatever the run's length, a sub-second one included.
  const total = attempts.reduce(
    (sum, attempt) => sum + (attempt.duration ?? 0) + (attempt.waited ?? 0),
    0,
  );
  const share = (seconds: number | null) => (total > 0 ? (seconds ?? 0) / total : 0);
  return (
    <div
      aria-hidden
      className="flex min-w-0 items-center gap-px overflow-hidden border-b border-border px-3 py-3"
    >
      {attempts.map((attempt, index) => (
        <span key={attempt.key} className="contents">
          {attempt.waited === null ? null : (
            <span
              className="relative flex h-4 min-w-0 items-center"
              style={{ flex: `${share(attempt.waited)} 1 0` }}
            >
              <span className="h-px w-full border-t border-dashed border-border" />
              <span className="absolute inset-x-0 -top-3 truncate text-center text-[10px] leading-3 tabular-nums text-muted-foreground">
                {formatSpan(attempt.waited)}
              </span>
            </span>
          )}
          <span
            className={cn(
              "flex h-4 min-w-0 items-center justify-center overflow-hidden rounded-sm text-[10px] leading-none font-medium tabular-nums",
              attempt.status === "passed"
                ? "bg-success/80 text-background"
                : attempt.status === "running"
                  ? "animate-pulse bg-[var(--color-timeline-accent,var(--primary))] text-background motion-reduce:animate-none"
                  : "bg-destructive/75 text-background",
            )}
            style={{
              flex: `${share(attempt.duration)} 1 0`,
              minWidth: index === last ? 2 : undefined,
            }}
          >
            {index + 1}
          </span>
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Waiting

export function Waiting({ props }: { props: Props }) {
  // One 1s clock for the card, running while its root is on screen and a
  // wait is live; each tick recomputes every age and the order. The root
  // wraps both the error and the list, so the observer survives either.
  const [ref, visible] = useVisible<HTMLDivElement>();
  const [now, setNow] = useState(() => Date.now());
  const read = useMemo(() => readWaiting(props.items, now), [props.items, now]);
  const live = read.ok && read.value.some((item) => item.since !== null);
  useEffect(() => {
    if (!visible || !live) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [visible, live]);
  return (
    <div ref={ref} className="min-w-0">
      {read.ok ? <WaitingList items={read.value} now={now} /> : <ErrorLine message={read.error} />}
    </div>
  );
}

function WaitingList({ items, now }: { items: readonly Keyed<WaitItem>[]; now: number }) {
  const yours = items.filter((item) => item.on === "you").length;
  return (
    <Panel
      label="Waiting"
      header={
        <>
          <Lead icon="TimeSchedule" label={`Waiting on ${items.length}`}>
            {items.length > 1 ? "yours first, then longest" : null}
          </Lead>
          {yours > 0 ? (
            <span
              className={cn(
                "mr-2 shrink-0 whitespace-nowrap font-medium tabular-nums",
                TONE_TEXT.warn,
              )}
            >
              {yours} on you
            </span>
          ) : null}
        </>
      }
    >
      <ul className="@container m-0 flex min-w-0 list-none flex-col p-0">
        {items.map((item) => (
          <Row key={item.key}>
            <WaitLine item={item} seconds={waitedSeconds(item, now)} />
          </Row>
        ))}
      </ul>
    </Panel>
  );
}

/** A wait: the request keeps the row's width; its action sits beside it when the frame is wide, under it when narrow. */
function WaitLine({ item, seconds }: { item: WaitItem; seconds: number | null }) {
  const yours = item.on === "you";
  const action = item.action !== null && isNode(item.action) ? item.action : null;
  return (
    <div className="flex min-h-9 min-w-0 flex-col gap-1.5 px-3 py-1.5 @md:flex-row @md:items-center @md:gap-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon
          name={WAIT_ICON[item.on]}
          aria-hidden
          className={cn("size-3.5 shrink-0", yours ? TONE_TEXT.warn : "text-muted-foreground")}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn(TITLE, yours && "font-medium")} title={item.what}>
            {item.what}
          </span>
          <span
            className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
            title={item.note ?? undefined}
          >
            <span className={cn(yours && TONE_TEXT.warn)}>on {item.who}</span>
            {item.note === null ? null : ` · ${item.note}`}
          </span>
        </span>
        {item.since !== null ? (
          <time
            dateTime={new Date(item.since).toISOString()}
            title={new Date(item.since).toLocaleString()}
            className={cn(META, "min-w-10 text-right")}
          >
            {waitLabel(seconds)}
          </time>
        ) : seconds === null ? null : (
          <span className={cn(META, "min-w-10 text-right")}>{waitLabel(seconds)}</span>
        )}
      </div>
      {action === null ? null : (
        <div className="flex min-w-0 max-w-full pl-[22px] @md:max-w-[45%] @md:shrink-0 @md:pl-0">
          <RenderNode node={action} />
        </div>
      )}
    </div>
  );
}
