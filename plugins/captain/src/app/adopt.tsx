import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  type PluginThreadAction,
  type PluginThreadActionDataInput,
  type PluginThreadActionItemInput,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  ADOPT_GOAL_MAX,
  ADOPT_TITLE_MAX,
  captainContract,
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
import { taskUrl } from "./task-status.tsx";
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

/**
 * Adopt into Captain: a thread-menu action that opens a dialog picking the
 * Captain, the task and the role, then calls the `adopt` RPC, which runs the
 * path `bb captain dispatch <task> --role <role> --thread <id>` runs.
 */

export const ADOPT_LABEL = "Adopt into Captain…";
export const ADOPT_ICON = "UserRoundPlus";
const NO_INPUT = {};
const NEW_TASK = "new";
/** 44 px controls where the dialog is a bottom sheet or the pointer is coarse. */
const TOUCH = "max-md:h-11 pointer-coarse:h-11";

type Role = AdoptInput["role"];
type CaptainOption = AdoptOptions["captains"][number];
type TaskOption = CaptainOption["tasks"][number];

/** What every thread menu row reads: the live Captains, and whose crew each shown thread is. */
export type AdoptData = {
  captains: ReadonlySet<string>;
  /** Thread id → the Captain it is crew of on a task; null, or absent while unread, otherwise. */
  crewOf: Readonly<Record<string, string | null>>;
};

const NO_CREW: Readonly<Record<string, string | null>> = {};

/** One shared `captains` read, and one batched `crewOf` read over the rows on screen. */
export function useAdoptData({ threadIds }: PluginThreadActionDataInput): AdoptData | null {
  const read = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
  // Keyed by content, so a refetch with the same Captains keeps every row's item stable.
  const shape = read.data?.ids.join(",");
  const captains = useMemo(
    () => (shape === undefined ? null : new Set(shape === "" ? [] : shape.split(","))),
    [shape],
  );
  const crew = useRpcKeyedQuery({
    contract: captainContract,
    method: "crewOf",
    keys: threadIds,
    enabled: captains !== null && captains.size > 0,
  });
  const crewOf = crew.data ?? NO_CREW;
  return useMemo(() => (captains === null ? null : { captains, crewOf }), [captains, crewOf]);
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
 * finish it.
 */
export function adoptItem({
  thread,
  data,
}: Pick<
  PluginThreadActionItemInput<AdoptData | null>,
  "thread" | "data"
>): PluginThreadAction | null {
  if (data === null || data === undefined || data.captains.size === 0) return null;
  if (data.captains.has(thread.id)) return null;
  const parent = thread.parentThreadId;
  const crewOfParent =
    parent !== null && data.captains.has(parent) && data.crewOf[thread.id] === parent;
  if (crewOfParent && data.captains.size === 1) return disabledItem("Already a Captain's crew");
  if (thread.archivedAt !== null) return disabledItem("Archived");
  if (crewOfParent) {
    return {
      label: ADOPT_LABEL,
      detail: "Move to another Captain",
      icon: ADOPT_ICON,
      run: () => openAdopt(thread.id),
    };
  }
  return { label: ADOPT_LABEL, icon: ADOPT_ICON, run: () => openAdopt(thread.id) };
}

// The dialog outlives the menu that opened it, so it mounts in an app overlay
// that reads which thread to adopt from here. Each open gets its own key.
let request: { threadId: string; opened: number } | null = null;
let opens = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function setRequest(threadId: string | null): void {
  request = threadId === null ? null : { threadId, opened: ++opens };
  for (const listener of listeners) listener();
}
/**
 * Where focus goes when the dialog closes. The menu item that opened it is
 * gone by then, so its menu's trigger, when one is still open; a context menu
 * has none and leaves focus to the dialog.
 */
let returnFocus: HTMLElement | null = null;
export const openAdopt = (threadId: string) => {
  const trigger = document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
  returnFocus = trigger instanceof HTMLElement ? trigger : null;
  setRequest(threadId);
};
const closeAdopt = () => {
  const target = returnFocus;
  returnFocus = null;
  setRequest(null);
  // After the dialog's own focus scope lets go on unmount.
  if (target !== null) requestAnimationFrame(() => target.isConnected && target.focus());
};

/** Renders nothing and reads nothing until an Adopt action names a thread. */
export function AdoptOverlay() {
  const current = useSyncExternalStore(subscribe, () => request);
  if (current === null) return null;
  return <AdoptDialog key={current.opened} threadId={current.threadId} open={current.opened} />;
}

function AdoptDialog({ threadId, open }: { threadId: string; open: number }) {
  // Keyed by the open, so the form always seeds from a read made for this open.
  const options = useRpcQuery({
    contract: captainContract,
    method: "adoptOptions",
    input: { threadId, open },
  });
  const data = options.data;
  // With one Captain there is no picker, so the description names it.
  const only = data?.captains.length === 1 ? data.captains[0]?.name : undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && closeAdopt()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Adopt into Captain</DialogTitle>
          <DialogDescription data-captain-prose="">
            The thread moves under {only ?? "a Captain"} as crew on a task. Adopting starts no new
            turn.
          </DialogDescription>
        </DialogHeader>
        {data !== undefined ? (
          <AdoptForm options={data} />
        ) : options.error !== null ? (
          <LoadError message={options.error.message} retry={() => void options.refetch()} />
        ) : (
          <FormSkeleton />
        )}
      </DialogContent>
    </Dialog>
  );
}

function LoadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <>
      <Alert variant="destructive" role="alert">
        <AlertDescription>{message}</AlertDescription>
      </Alert>
      <DialogFooter>
        <Button variant="outline" className={TOUCH} onClick={retry}>
          Retry
        </Button>
      </DialogFooter>
    </>
  );
}

/** The form's own shape (Task, Title, Role, buttons), so the dialog keeps its height when it loads. */
function FormSkeleton() {
  const field = (
    <div className="flex flex-col gap-1.5">
      <div className="h-[1lh] w-16 animate-pulse rounded bg-muted text-sm leading-snug motion-reduce:animate-none" />
      <div
        className={`h-9 animate-pulse rounded-md bg-muted motion-reduce:animate-none ${TOUCH}`}
      />
    </div>
  );
  return (
    <div className="flex flex-col gap-4" aria-busy aria-label="Loading">
      {field}
      {field}
      {field}
      <div className="flex justify-end gap-2">
        <div
          className={`h-9 w-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none ${TOUCH}`}
        />
        <div
          className={`h-9 w-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none ${TOUCH}`}
        />
      </div>
    </div>
  );
}

/**
 * The Captain whose repos include the thread's project, else the first; never
 * the one it is crew of already while another can take it.
 */
function defaultCaptain(options: AdoptOptions): CaptainOption | undefined {
  const others = options.captains.filter((captain) => captain.id !== options.current?.id);
  const pool = others.length > 0 ? others : options.captains;
  const own = pool.find((captain) =>
    captain.repos.some((repo) => repo.bbProjectId === options.thread.projectId),
  );
  return own ?? pool[0];
}

/** The repo a new task goes in: the thread's own project's, else the Captain's first. */
function defaultRepo(captain: CaptainOption | undefined, projectId: string): string {
  const own = captain?.repos.find((repo) => repo.bbProjectId === projectId);
  return own?.key ?? captain?.repos[0]?.key ?? "";
}

const roleLabel = (options: AdoptOptions, role: Role) =>
  options.roles.find((each) => each.value === role)?.label ?? role;

type Submitted = {
  captainId: string;
  captain: string;
  role: string;
  moved: boolean;
  result: AdoptResult;
};

type Fields = {
  captain: CaptainOption;
  threadId: string;
  task: string;
  title: string;
  repo: string;
  role: Role;
  goal: string;
  /** The Captain the thread is crew of now, when the picked one is another: Adopt moves it. */
  moveFrom: string | null;
};

/** What Adopt sends for the fields, and whether it may: the Captain can take it and the task is free. */
function adoptInput(fields: Fields): { input: AdoptInput; valid: boolean } {
  const { captain, task, title, repo, role, goal, moveFrom } = fields;
  const creating = task === NEW_TASK;
  const picked = captain.tasks.find((each) => each.key === task);
  const free = creating
    ? title.trim() !== "" && repo !== ""
    : picked?.held.includes(role) === false;
  return {
    input: {
      captainId: captain.id,
      threadId: fields.threadId,
      role,
      task: creating
        ? { kind: "new", projectKey: repo, title: title.trim() }
        : { kind: "existing", key: task },
      ...(goal.trim() === "" ? {} : { goal: goal.trim() }),
      ...(moveFrom === null ? {} : { moveFrom }),
    },
    valid: captain.blockers.length === 0 && free,
  };
}

function AdoptForm({ options }: { options: AdoptOptions }) {
  const [pickedCaptain, setPickedCaptain] = useState(() => defaultCaptain(options)?.id ?? "");
  // A Captain archived while the dialog is open falls back to the default one.
  const captain =
    options.captains.find((each) => each.id === pickedCaptain) ?? defaultCaptain(options);
  const [task, setTask] = useState(NEW_TASK);
  const [title, setTitle] = useState(() => options.thread.title.slice(0, ADOPT_TITLE_MAX));
  const [repo, setRepo] = useState(() => defaultRepo(captain, options.thread.projectId));
  const [role, setRole] = useState<Role>("implement");
  const [goal, setGoal] = useState("");
  const adopt = useRpcMutation({ contract: captainContract, method: "adopt" });
  const [submitted, setSubmitted] = useState<Submitted | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);

  if (captain === undefined) {
    return <EmptyState message="No live Captain to adopt into." />;
  }
  if (submitted?.result.ok === true) return <Adopted submitted={submitted} />;

  const pickCaptain = (id: string) => {
    setPickedCaptain(id);
    setTask(NEW_TASK);
    setRepo(
      defaultRepo(
        options.captains.find((each) => each.id === id),
        options.thread.projectId,
      ),
    );
    setSubmitted(null);
  };
  const current = options.current;
  const moving = current !== null && current.id !== captain.id ? current : null;
  const fields = {
    captain,
    threadId: options.thread.id,
    task,
    title,
    repo,
    role,
    goal,
    moveFrom: moving?.id ?? null,
  };
  const { input, valid } = adoptInput(fields);
  const ready = valid && !adopt.isPending;
  const creating = task === NEW_TASK;
  const submit = async () => {
    setSubmitted(null);
    // The names shown on success are the ones sent, not whatever the fields hold by then.
    const sent = {
      captainId: captain.id,
      captain: captain.name,
      role: roleLabel(options, role),
      moved: moving !== null,
    };
    try {
      setSubmitted({ ...sent, result: await adopt.mutate(input) });
    } catch {
      // `adopt.error` holds the failure; the form shows it.
    }
  };
  const blockers = submitted?.result.ok === false ? submitted.result.blockers : captain.blockers;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void submit();
      }}
    >
      <fieldset disabled={adopt.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        {options.captains.length > 1 ? (
          <CaptainField
            options={options}
            value={captain.id}
            onChange={pickCaptain}
            focusRef={first}
          />
        ) : null}
        <TaskField
          captain={captain}
          role={role}
          roleName={roleLabel(options, role)}
          value={task}
          onChange={setTask}
          tasksError={options.tasksError}
          focusRef={options.captains.length > 1 ? undefined : first}
        />
        {creating ? (
          <NewTaskFields
            captain={captain}
            title={title}
            onTitle={setTitle}
            repo={repo}
            onRepo={setRepo}
          />
        ) : null}
        <RoleField options={options} value={role} onChange={setRole} />
        <GoalField value={goal} onChange={setGoal} />
      </fieldset>
      {moving === null ? null : (
        <Alert role="none" data-testid="captain-adopt-move">
          <AlertDescription>
            {moving.name} has this thread now. Adopting moves it to {captain.name}.
          </AlertDescription>
        </Alert>
      )}
      <Problems blockers={blockers} error={adopt.error?.message ?? null} />
      <DialogFooter>
        <Button type="button" variant="outline" className={TOUCH} onClick={closeAdopt}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={!ready}>
          {adopt.isPending
            ? moving === null
              ? "Adopting…"
              : "Moving…"
            : moving === null
              ? "Adopt"
              : `Move to ${captain.name}`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The server's detail is the CLI's line, such as "contract on first tell; contract
 * not sent: …". Said here as what happens next, in the dialog's words.
 */
export function adoptedDetail(detail: string): string[] {
  return detail
    .split("; ")
    .filter((part) => part !== "")
    .map((part) => {
      if (part === "contract sent") return "The thread has its brief.";
      if (part === "contract on first tell")
        return "It gets its brief with the Captain's next message.";
      const notSent = /^contract not sent: (.+)$/u.exec(part);
      return notSent ? `Its brief was not sent: ${notSent[1]}` : part;
    });
}

/** Optional: what the Captain should do with the thread, sent to it once the thread is crew. */
function GoalField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <KitField className="gap-1.5">
      <FieldLabel htmlFor="captain-adopt-goal">What should the Captain do with this?</FieldLabel>
      <Input
        id="captain-adopt-goal"
        value={value}
        maxLength={ADOPT_GOAL_MAX}
        placeholder="Optional, such as finish the fix and open a PR"
        className={TOUCH}
        onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/gu, " "))}
      />
      <FieldDescription data-captain-prose="">
        The Captain gets this as soon as the thread is its crew.
      </FieldDescription>
    </KitField>
  );
}

function Adopted({ submitted }: { submitted: Submitted }) {
  const navigate = useBbNavigate();
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => done.current?.focus(), []);
  const { result } = submitted;
  if (!result.ok) return null;
  return (
    <>
      <output data-captain-prose="" className="block text-sm">
        {submitted.moved ? "Moved to" : "Adopted into"} {submitted.captain} as {submitted.role} on{" "}
        {result.task}
        {result.created ? " (new task)" : ""}.
      </output>
      {[...adoptedDetail(result.detail), ...result.warnings].map((line) => (
        <p key={line} data-captain-prose="" className="text-xs text-muted-foreground">
          {line}
        </p>
      ))}
      <DialogFooter>
        <Button variant="outline" className={TOUCH} asChild>
          <a href={taskUrl(result.task)} onClick={closeAdopt}>
            Open {result.task}
          </a>
        </Button>
        <Button
          variant="outline"
          className={TOUCH}
          onClick={() => {
            closeAdopt();
            navigate.toThread(submitted.captainId);
          }}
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

function Problems({
  blockers,
  error,
}: {
  blockers: readonly { reason: string; fix: string }[];
  error: string | null;
}) {
  if (blockers.length === 0 && error === null) return null;
  return (
    <Alert variant="destructive" role="alert">
      {blockers.map((blocker) => (
        <Fragment key={blocker.reason}>
          <AlertTitle>{blocker.reason}</AlertTitle>
          <AlertDescription>Fix: {blocker.fix}</AlertDescription>
        </Fragment>
      ))}
      {error === null ? null : <AlertTitle>{error}</AlertTitle>}
    </Alert>
  );
}

function Field({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <KitField className="min-w-0 gap-1.5">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children}
    </KitField>
  );
}

/** A select whose list stays inside the window and truncates long rows. */
function Picker({
  id,
  value,
  onChange,
  focusRef,
  children,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  focusRef?: RefObject<HTMLButtonElement | null> | undefined;
  children: ReactNode;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} ref={focusRef} className={TOUCH}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
        <SelectGroup>{children}</SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** One row of a picker: a truncated label, and an optional reason it is unavailable. */
function Row({
  value,
  label,
  note,
  disabled,
}: {
  value: string;
  label: string;
  note?: string;
  disabled?: boolean;
}) {
  return (
    <SelectItem value={value} disabled={disabled === true} className="[&>span]:min-w-0">
      <span className="block truncate" title={label}>
        {label}
      </span>
      {note === undefined ? null : (
        <span className="block truncate text-xs text-muted-foreground" title={note}>
          {note}
        </span>
      )}
    </SelectItem>
  );
}

function CaptainField({
  options,
  value,
  onChange,
  focusRef,
}: {
  options: AdoptOptions;
  value: string;
  onChange: (id: string) => void;
  focusRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Field label="Captain" id="captain-adopt-captain">
      <Picker id="captain-adopt-captain" value={value} onChange={onChange} focusRef={focusRef}>
        {options.captains.map((each) => (
          <Row key={each.id} value={each.id} label={each.name} />
        ))}
      </Picker>
    </Field>
  );
}

function TaskField({
  captain,
  role,
  roleName,
  value,
  onChange,
  tasksError,
  focusRef,
}: {
  captain: CaptainOption;
  role: Role;
  roleName: string;
  value: string;
  onChange: (key: string) => void;
  tasksError: string | null;
  focusRef: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const heldNote = (each: TaskOption) =>
    each.held.includes(role) ? `Has a live ${roleName} thread` : undefined;
  return (
    <Field label="Task" id="captain-adopt-task">
      <Picker id="captain-adopt-task" value={value} onChange={onChange} focusRef={focusRef}>
        <Row value={NEW_TASK} label="New task from the thread's title" />
        {captain.tasks.map((each) => {
          const note = heldNote(each);
          return (
            <Row
              key={each.key}
              value={each.key}
              label={`${each.key} · ${each.title}`}
              disabled={note !== undefined}
              {...(note === undefined ? {} : { note })}
            />
          );
        })}
      </Picker>
      {tasksError === null ? null : (
        <FieldDescription>Open tasks not listed: {tasksError}</FieldDescription>
      )}
    </Field>
  );
}

function NewTaskFields({
  captain,
  title,
  onTitle,
  repo,
  onRepo,
}: {
  captain: CaptainOption;
  title: string;
  onTitle: (title: string) => void;
  repo: string;
  onRepo: (key: string) => void;
}) {
  return (
    <>
      <Field label="Title" id="captain-adopt-title">
        <Input
          id="captain-adopt-title"
          className={TOUCH}
          value={title}
          maxLength={ADOPT_TITLE_MAX}
          onChange={(event) => onTitle(event.target.value)}
        />
      </Field>
      {captain.repos.length > 1 ? (
        <Field label="Repo" id="captain-adopt-repo">
          <Picker id="captain-adopt-repo" value={repo} onChange={onRepo}>
            {captain.repos.map((each) => (
              <Row key={each.key} value={each.key} label={`${each.name} (${each.key})`} />
            ))}
          </Picker>
        </Field>
      ) : null}
    </>
  );
}

function RoleField({
  options,
  value,
  onChange,
}: {
  options: AdoptOptions;
  value: Role;
  onChange: (role: Role) => void;
}) {
  return (
    <Field label="Role" id="captain-adopt-role">
      <Picker id="captain-adopt-role" value={value} onChange={(next) => onChange(next as Role)}>
        {options.roles.map((each) => (
          <Row key={each.value} value={each.value} label={each.label} />
        ))}
      </Picker>
    </Field>
  );
}
