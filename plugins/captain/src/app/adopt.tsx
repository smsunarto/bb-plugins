import { TaskUrlLink } from "./task-url-link.tsx";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  type PluginThreadAction,
  type PluginThreadActionDataInput,
  type PluginThreadActionItemInput,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  ADOPT_GOAL_MAX,
  ADOPT_TITLE_MAX,
  type AdoptInput,
  type AdoptOptions,
  type AdoptResult,
} from "../contract/rpc.ts";
import { Alert, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { openTitle, taskLink } from "../contract/task-url.ts";
import { FieldDescription, FieldLabel, Field as KitField } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { ErrorAlert, StillSkeleton } from "./banner-dismiss.tsx";
import { reconcileHeaders, useHeaderHintsKey } from "./header-hints.ts";
import { LoadingStatus, useLastLoaded, useReadAgain } from "./loading.tsx";
import { createValueStore, NO_INPUT } from "./collapsed-storage.ts";
import {
  useCaptainKeyedQuery,
  useCaptainMutation,
  useCaptainQuery,
  useIdSet,
} from "./rpc-hooks.ts";

/**
 * Adopt into Captain: a thread-menu action that opens a dialog picking the
 * Captain, the task and the role, then calls the `adopt` RPC, which runs the
 * path `bb captain dispatch <task> --role <role> --thread <id>` runs.
 */

export const ADOPT_LABEL = "Adopt into Captain…";
export const ADOPT_ICON = "UserRoundPlus";
const NEW_TASK = "new";
/** 44 px controls where the dialog is a bottom sheet or the pointer is coarse. */
const TOUCH = "max-md:h-11 pointer-coarse:h-11";

type Role = AdoptInput["role"];
type CaptainOption = AdoptOptions["captains"][number];

/** What every thread menu row reads: the live Captains, and whose crew each shown thread is. */
export type AdoptData = {
  captains: ReadonlySet<string>;
  /** Thread id → the Captain it is crew of on a task; null, or absent while unread, otherwise. */
  crewOf: Readonly<Record<string, string | null>>;
  /** The `crewOf` read failed, so a missing thread is not one still being read. */
  crewFailed: boolean;
};

const NO_CREW: Readonly<Record<string, string | null>> = {};

/** One shared `captains` read, and one batched `crewOf` read over the rows on screen. */
export function useAdoptData({ threadIds }: PluginThreadActionDataInput): AdoptData | null {
  const captains = useIdSet(useCaptainQuery("captains", NO_INPUT).data?.ids);
  const crew = useCaptainKeyedQuery("crewOf", threadIds, captains !== null && captains.size > 0);
  const crewOf = crew.data ?? NO_CREW;
  const key = useHeaderHintsKey();
  useLayoutEffect(() => {
    if (captains) reconcileHeaders(key, captains, crewOf);
  }, [key, captains, crewOf]);
  const crewFailed = crew.error !== null;
  return useMemo(
    () => (captains === null ? null : { captains, crewOf, crewFailed }),
    [captains, crewOf, crewFailed],
  );
}

const disabledItem = (detail: string): PluginThreadAction => ({
  label: ADOPT_LABEL,
  detail,
  icon: ADOPT_ICON,
  disabled: true,
  run: () => {},
});

/**
 * Hidden while no Captain is live and for a Captain's own thread; disabled for
 * an archived thread, and for its parent Captain's crew on a task unless
 * another Captain is live to move it to. A Captain's child on no task, such as
 * one whose adopt stopped before the attach, stays enabled so the dialog can
 * finish it. Until a Captain's child is read, its item waits in place: a menu
 * item takes only text, so it says Loading rather than shimmers.
 */
export function adoptItem({
  thread,
  data,
}: Pick<
  PluginThreadActionItemInput<AdoptData | null>,
  "thread" | "data"
>): PluginThreadAction | null {
  if (!data || data.captains.size === 0 || data.captains.has(thread.id)) return null;
  const parent = thread.parentThreadId;
  const ofCaptain = parent !== null && data.captains.has(parent);
  if (ofCaptain && data.crewOf[thread.id] === undefined && !data.crewFailed)
    return disabledItem("Loading…");
  const crewOfParent = ofCaptain && data.crewOf[thread.id] === parent;
  if (crewOfParent && data.captains.size === 1) return disabledItem("Already a Captain's crew");
  if (thread.archivedAt !== null) return disabledItem("Archived");
  return {
    label: ADOPT_LABEL,
    ...(crewOfParent ? { detail: "Move to another Captain" } : {}),
    icon: ADOPT_ICON,
    run: () => openAdopt(thread.id),
  };
}

// The dialog outlives the menu that opened it, so it mounts in an app overlay
// that reads which thread to adopt from here. Each open gets its own key.
let opens = 0;
const adoptRequest = createValueStore<{ threadId: string; opened: number } | null>(null);
let returnFocus: HTMLElement | null = null;
export const openAdopt = (threadId: string) => {
  const trigger = document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
  returnFocus = trigger instanceof HTMLElement ? trigger : null;
  adoptRequest.set({ threadId, opened: ++opens });
};
const closeAdopt = () => {
  const target = returnFocus;
  returnFocus = null;
  adoptRequest.set(null);
  // After the dialog's own focus scope lets go on unmount.
  if (target) requestAnimationFrame(() => target.isConnected && target.focus());
};

/** Renders nothing and reads nothing until an Adopt action names a thread. */
export function AdoptOverlay() {
  const cur = adoptRequest.use();
  return cur ? <AdoptDialog key={cur.opened} threadId={cur.threadId} open={cur.opened} /> : null;
}

function AdoptDialog({ threadId, open }: { threadId: string; open: number }) {
  // Keyed by the open, so the form always seeds from a read made for this open.
  const options = useCaptainQuery("adoptOptions", { threadId, open });
  // An answer that says tasks still load is data to bb, which then keeps the error while it retries.
  const error = options.isFetching ? null : options.error;
  // A form in use stays, even if Tasks starts again behind it.
  const read = useLastLoaded(options.data, `${open}`);
  const data = read?.loading ? undefined : read;
  useReadAgain(options, read?.loading === true && !error);
  // Already read for the menu that opened this; more than one adds the Captain picker.
  const captains = useCaptainQuery("captains", NO_INPUT).data?.ids.length ?? 1;
  // With one Captain there is no picker, so the description names it.
  const only = data?.captains.length === 1 ? data.captains[0]?.name : undefined;
  return (
    <Dialog open onOpenChange={(next) => !next && closeAdopt()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Adopt into Captain</DialogTitle>
          <DialogDescription data-captain-prose="">
            The thread moves under {only ?? "a Captain"} as crew on a task. Adopting starts no new
            turn.
          </DialogDescription>
        </DialogHeader>
        <LoadingStatus busy={data === undefined && !error} label="Loading…" />
        {data ? (
          <AdoptForm options={data} />
        ) : error ? (
          <>
            <ErrorAlert role="alert" descriptionClassName="">
              {error.message}
            </ErrorAlert>
            <DialogFooter>
              <Button variant="outline" className={TOUCH} onClick={() => void options.refetch()}>
                Retry
              </Button>
            </DialogFooter>
          </>
        ) : (
          // The form's own shape (Task, Title, Role, what to do, buttons), so the dialog keeps its
          // height when it loads.
          <div className="flex flex-col gap-4" aria-busy data-testid="captain-adopt-loading">
            {[...(captains > 1 ? ["captain"] : []), "task", "title", "role", "goal"].map(
              (field) => (
                <div key={field} className="flex flex-col gap-1.5">
                  <StillSkeleton
                    className={`h-[1lh] rounded text-sm leading-snug ${field === "goal" ? "w-56" : "w-16"}`}
                  />
                  <StillSkeleton className={`h-9 rounded-md ${TOUCH}`} />
                  {field === "goal" ? (
                    // Its own words unseen, which take two lines on a phone.
                    <StillSkeleton className="w-fit rounded text-sm leading-normal">
                      <span className="invisible">{GOAL_HINT}</span>
                    </StillSkeleton>
                  ) : null}
                </div>
              ),
            )}
            <DialogFooter>
              {[0, 1].map((i) => (
                <StillSkeleton key={i} className={`h-9 rounded-md sm:w-20 ${TOUCH}`} />
              ))}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The Captain whose repos include the thread's project, else the first; never
 * the one it is crew of already while another can take it.
 */
function defaultCaptain(options: AdoptOptions): CaptainOption | undefined {
  const others = options.captains.filter((c) => c.id !== options.current?.id);
  const pool = others.length > 0 ? others : options.captains;
  return (
    pool.find((c) => c.repos.some((r) => r.bbProjectId === options.thread.projectId)) ?? pool[0]
  );
}

/** The repo a new task goes in: the thread's own project's, else the Captain's first. */
const defaultRepo = (captain: CaptainOption | undefined, projectId: string): string =>
  captain?.repos.find((r) => r.bbProjectId === projectId)?.key ?? captain?.repos[0]?.key ?? "";

const roleLabel = (options: AdoptOptions, role: Role) =>
  options.roles.find((each) => each.value === role)?.label ?? role;

type Submitted = {
  captainId: string;
  captain: string;
  role: string;
  moved: boolean;
  result: AdoptResult;
};

const initialFields = (options: AdoptOptions) => {
  const captain = defaultCaptain(options);
  return {
    captainId: captain?.id ?? "",
    task: NEW_TASK,
    title: options.thread.title.slice(0, ADOPT_TITLE_MAX),
    repo: defaultRepo(captain, options.thread.projectId),
    role: "implement" as Role,
    goal: "",
  };
};
type AdoptFields = ReturnType<typeof initialFields>;

/** What Adopt sends for the fields, and whether it may: the Captain can take it and the task is free. */
function adoptInput(
  captain: CaptainOption,
  threadId: string,
  { task, title, repo, role, goal }: AdoptFields,
  moveFrom: string | null,
): { input: AdoptInput; valid: boolean } {
  const creating = task === NEW_TASK;
  const trimmedTitle = title.trim();
  const trimmedGoal = goal.trim();
  const free = creating
    ? trimmedTitle !== "" && repo !== ""
    : captain.tasks.find((each) => each.key === task)?.held.includes(role) === false;
  return {
    input: {
      captainId: captain.id,
      threadId,
      role,
      task: creating
        ? { kind: "new", projectKey: repo, title: trimmedTitle }
        : { kind: "existing", key: task },
      ...(trimmedGoal ? { goal: trimmedGoal } : {}),
      ...(moveFrom ? { moveFrom } : {}),
    },
    valid: captain.blockers.length === 0 && free,
  };
}

function taskSelectRows(options: AdoptOptions, captain: CaptainOption, role: Role): SelectRow[] {
  const note = `Has a live ${roleLabel(options, role)} thread`;
  return [
    { value: NEW_TASK, label: "New task from the thread's title" },
    ...captain.tasks.map((each) => {
      const held = each.held.includes(role);
      return {
        value: each.key,
        label: `${each.key} · ${each.title}`,
        disabled: held,
        ...(held ? { note } : {}),
      };
    }),
  ];
}

function useAdoptForm(options: AdoptOptions) {
  const [fields, setFields] = useState(() => initialFields(options));
  // A Captain archived while the dialog is open falls back to the default one.
  const captain =
    options.captains.find((each) => each.id === fields.captainId) ?? defaultCaptain(options);
  const adopt = useCaptainMutation("adopt");
  const [submitted, setSubmitted] = useState<Submitted | null>(null);
  const patch = (update: Partial<AdoptFields>) => setFields((cur) => ({ ...cur, ...update }));
  const pickCaptain = (id: string) => {
    const next = options.captains.find((each) => each.id === id);
    patch({ captainId: id, task: NEW_TASK, repo: defaultRepo(next, options.thread.projectId) });
    setSubmitted(null);
  };
  const moving = captain && options.current?.id !== captain.id ? options.current : null;
  const { input, valid } = captain
    ? adoptInput(captain, options.thread.id, fields, moving?.id ?? null)
    : { input: null, valid: false };
  const submit = async () => {
    if (!captain || !input) return;
    setSubmitted(null);
    // The names shown on success are the ones sent, not whatever the fields hold by then.
    const sent = {
      captainId: captain.id,
      captain: captain.name,
      role: roleLabel(options, fields.role),
      moved: moving !== null,
    };
    try {
      setSubmitted({ ...sent, result: await adopt.mutate(input) });
    } catch {
      // `adopt.error` holds the failure; the form shows it.
    }
  };
  const pending = adopt.isPending;
  const submitLabel = pending
    ? moving
      ? "Moving…"
      : "Adopting…"
    : moving
      ? `Move to ${captain?.name ?? ""}`
      : "Adopt";
  return {
    captain,
    fields,
    moving,
    ready: valid && !pending && input !== null,
    pending,
    submitLabel,
    error: adopt.error?.message ?? null,
    submitted,
    blockers:
      submitted?.result.ok === false ? submitted.result.blockers : (captain?.blockers ?? []),
    patch,
    pickCaptain,
    submit,
  };
}

function AdoptForm({ options }: { options: AdoptOptions }) {
  const form = useAdoptForm(options);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  const { captain, fields, moving, ready, pending, submitted, patch } = form;
  if (captain === undefined) return <EmptyState message="No live Captain to adopt into." />;
  if (submitted?.result.ok === true) return <Adopted submitted={submitted} />;
  const multiCaptain = options.captains.length > 1;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void form.submit();
      }}
    >
      <fieldset disabled={pending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        {multiCaptain ? (
          <SelectField
            label="Captain"
            id="captain-adopt-captain"
            value={captain.id}
            onChange={form.pickCaptain}
            focusRef={first}
            rows={options.captains.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : null}
        <SelectField
          label="Task"
          id="captain-adopt-task"
          value={fields.task}
          onChange={(task) => patch({ task })}
          focusRef={multiCaptain ? undefined : first}
          description={
            options.tasksError ? `Open tasks not listed: ${options.tasksError}` : undefined
          }
          rows={taskSelectRows(options, captain, fields.role)}
        />
        {fields.task === NEW_TASK ? (
          <>
            <KitField className="min-w-0 gap-1.5">
              <FieldLabel htmlFor="captain-adopt-title">Title</FieldLabel>
              <Input
                id="captain-adopt-title"
                className={TOUCH}
                value={fields.title}
                maxLength={ADOPT_TITLE_MAX}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </KitField>
            {captain.repos.length > 1 ? (
              <SelectField
                label="Repo"
                id="captain-adopt-repo"
                value={fields.repo}
                onChange={(repo) => patch({ repo })}
                rows={captain.repos.map((each) => ({
                  value: each.key,
                  label: `${each.name} (${each.key})`,
                }))}
              />
            ) : null}
          </>
        ) : null}
        <SelectField
          label="Role"
          id="captain-adopt-role"
          value={fields.role}
          onChange={(role) => patch({ role: role as Role })}
          rows={options.roles}
        />
        <KitField className="gap-1.5">
          <FieldLabel htmlFor="captain-adopt-goal">
            What should the Captain do with this?
          </FieldLabel>
          <Input
            id="captain-adopt-goal"
            value={fields.goal}
            maxLength={ADOPT_GOAL_MAX}
            placeholder="Optional, such as finish the fix and open a PR"
            className={TOUCH}
            onChange={(event) => patch({ goal: event.target.value.replace(/[\r\n]+/gu, " ") })}
          />
          <FieldDescription data-captain-prose="">{GOAL_HINT}</FieldDescription>
        </KitField>
      </fieldset>
      {moving ? (
        <Alert role="none" data-testid="captain-adopt-move">
          <AlertDescription>
            {moving.name} has this thread now. Adopting moves it to {captain.name}.
          </AlertDescription>
        </Alert>
      ) : null}
      <Problems blockers={form.blockers} error={form.error} />
      <DialogFooter>
        <Button type="button" variant="outline" className={TOUCH} onClick={closeAdopt}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={!ready}>
          {form.submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

const ADOPT_DETAIL_TEXT: Readonly<Record<string, string>> = {
  "contract sent": "The thread has its brief.",
  "contract on first tell": "It gets its brief with the Captain's next message.",
};

/**
 * The server's detail is the CLI's line, such as "contract on first tell; contract
 * not sent: …". Said here as what happens next, in the dialog's words.
 */
export const adoptedDetail = (detail: string): string[] =>
  detail
    .split("; ")
    .filter(Boolean)
    .map(
      (part) =>
        ADOPT_DETAIL_TEXT[part] ??
        part.replace(/^contract not sent: (.+)$/u, "Its brief was not sent: $1"),
    );

function Adopted({ submitted }: { submitted: Submitted }) {
  const navigate = useBbNavigate();
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => done.current?.focus(), []);
  const { result } = submitted;
  if (!result.ok) return null;
  const href = taskLink(result.task, result.taskUrl);
  const summary = `${submitted.moved ? "Moved to" : "Adopted into"} ${submitted.captain} as ${submitted.role} on ${result.task}${result.created ? " (new task)" : ""}.`;
  return (
    <>
      <output title={summary} data-captain-prose="" className="block min-w-0 truncate text-sm">
        {summary}
      </output>
      {[...adoptedDetail(result.detail), ...result.warnings].map((line) => (
        <p key={line} data-captain-prose="" className="text-xs text-muted-foreground">
          {line}
        </p>
      ))}
      <DialogFooter>
        {href && (
          <Button variant="outline" className={`min-w-0 ${TOUCH}`} asChild>
            <TaskUrlLink href={href} title={openTitle(result.task, href)} onClick={closeAdopt}>
              <span className="truncate">Open {result.task}</span>
            </TaskUrlLink>
          </Button>
        )}
        <Button
          variant="outline"
          className={TOUCH}
          onClick={() => (closeAdopt(), navigate.toThread(submitted.captainId))}
        >
          Open Captain
        </Button>
        <Button ref={done} className={TOUCH} onClick={closeAdopt}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

function Problems(p: {
  blockers: readonly { reason: string; fix: string }[];
  error: string | null;
}) {
  if (p.blockers.length === 0 && p.error === null) return null;
  return (
    <Alert variant="destructive" role="alert">
      {p.blockers.map((b) => (
        <Fragment key={b.reason}>
          <AlertTitle>{b.reason}</AlertTitle>
          <AlertDescription>Fix: {b.fix}</AlertDescription>
        </Fragment>
      ))}
      {p.error === null ? null : <AlertTitle>{p.error}</AlertTitle>}
    </Alert>
  );
}

const GOAL_HINT = "The Captain gets this as soon as the thread is its crew.";

type SelectRow = { value: string; label: string; note?: string; disabled?: boolean };

/** A labeled select whose list stays inside the window and truncates long rows. */
function SelectField({
  focusRef,
  ...p
}: {
  label: string;
  id: string;
  value: string;
  onChange: (value: string) => void;
  focusRef?: RefObject<HTMLButtonElement | null>;
  description?: string;
  rows: readonly SelectRow[];
}) {
  return (
    <KitField className="min-w-0 gap-1.5">
      <FieldLabel htmlFor={p.id}>{p.label}</FieldLabel>
      <Select value={p.value} onValueChange={p.onChange}>
        <SelectTrigger id={p.id} ref={focusRef} className={TOUCH}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
          <SelectGroup>
            {p.rows.map((row) => (
              <SelectItem
                key={row.value}
                value={row.value}
                disabled={row.disabled === true}
                className="[&>span]:min-w-0"
              >
                <span className="block truncate" title={row.label}>
                  {row.label}
                </span>
                {row.note ? (
                  <span className="block truncate text-xs text-muted-foreground" title={row.note}>
                    {row.note}
                  </span>
                ) : null}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {p.description ? <FieldDescription>{p.description}</FieldDescription> : null}
    </KitField>
  );
}
