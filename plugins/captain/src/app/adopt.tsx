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
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { pruneHeaders, useHeaderHintsKey } from "./header-hints.ts";
import { createValueStore, NO_INPUT } from "./collapsed-storage.ts";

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
  const key = useHeaderHintsKey();
  useLayoutEffect(() => {
    if (captains) pruneHeaders(key, captains, crewOf);
  }, [key, captains, crewOf]);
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
  if (target !== null) requestAnimationFrame(() => target.isConnected && target.focus());
};

/** Renders nothing and reads nothing until an Adopt action names a thread. */
export function AdoptOverlay() {
  const current = adoptRequest.use();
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
  return (
    <div className="flex flex-col gap-4" aria-busy aria-label="Loading">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex flex-col gap-1.5">
          <Skeleton className="h-[1lh] w-16 rounded text-sm leading-snug motion-reduce:animate-none" />
          <Skeleton className={`h-9 rounded-md motion-reduce:animate-none ${TOUCH}`} />
        </div>
      ))}
      <div className="flex justify-end gap-2">
        <Skeleton className={`h-9 w-20 rounded-md motion-reduce:animate-none ${TOUCH}`} />
        <Skeleton className={`h-9 w-20 rounded-md motion-reduce:animate-none ${TOUCH}`} />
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
          <SelectField
            label="Captain"
            id="captain-adopt-captain"
            value={captain.id}
            onChange={pickCaptain}
            focusRef={first}
            rows={options.captains.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : null}
        <SelectField
          label="Task"
          id="captain-adopt-task"
          value={task}
          onChange={setTask}
          focusRef={options.captains.length > 1 ? undefined : first}
          description={
            options.tasksError === null ? undefined : `Open tasks not listed: ${options.tasksError}`
          }
          rows={[
            { value: NEW_TASK, label: "New task from the thread's title" },
            ...captain.tasks.map((each) => {
              const note = each.held.includes(role)
                ? `Has a live ${roleLabel(options, role)} thread`
                : undefined;
              return {
                value: each.key,
                label: `${each.key} · ${each.title}`,
                disabled: note !== undefined,
                ...(note === undefined ? {} : { note }),
              };
            }),
          ]}
        />
        {creating ? (
          <>
            <KitField className="min-w-0 gap-1.5">
              <FieldLabel htmlFor="captain-adopt-title">Title</FieldLabel>
              <Input
                id="captain-adopt-title"
                className={TOUCH}
                value={title}
                maxLength={ADOPT_TITLE_MAX}
                onChange={(event) => setTitle(event.target.value)}
              />
            </KitField>
            {captain.repos.length > 1 ? (
              <SelectField
                label="Repo"
                id="captain-adopt-repo"
                value={repo}
                onChange={setRepo}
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
          value={role}
          onChange={(next) => setRole(next as Role)}
          rows={options.roles}
        />
        <KitField className="gap-1.5">
          <FieldLabel htmlFor="captain-adopt-goal">
            What should the Captain do with this?
          </FieldLabel>
          <Input
            id="captain-adopt-goal"
            value={goal}
            maxLength={ADOPT_GOAL_MAX}
            placeholder="Optional, such as finish the fix and open a PR"
            className={TOUCH}
            onChange={(event) => setGoal(event.target.value.replace(/[\r\n]+/gu, " "))}
          />
          <FieldDescription data-captain-prose="">
            The Captain gets this as soon as the thread is its crew.
          </FieldDescription>
        </KitField>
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

type SelectRow = { value: string; label: string; note?: string; disabled?: boolean };

/** A labeled select whose list stays inside the window and truncates long rows. */
function SelectField({
  label,
  id,
  value,
  onChange,
  focusRef,
  description,
  rows,
}: {
  label: string;
  id: string;
  value: string;
  onChange: (value: string) => void;
  focusRef?: RefObject<HTMLButtonElement | null> | undefined;
  description?: string | undefined;
  rows: readonly SelectRow[];
}) {
  return (
    <KitField className="min-w-0 gap-1.5">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} ref={focusRef} className={TOUCH}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
          <SelectGroup>
            {rows.map(({ value: rowValue, label: rowLabel, note, disabled }) => (
              <SelectItem
                key={rowValue}
                value={rowValue}
                disabled={disabled === true}
                className="[&>span]:min-w-0"
              >
                <span className="block truncate" title={rowLabel}>
                  {rowLabel}
                </span>
                {note === undefined ? null : (
                  <span className="block truncate text-xs text-muted-foreground" title={note}>
                    {note}
                  </span>
                )}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
    </KitField>
  );
}
