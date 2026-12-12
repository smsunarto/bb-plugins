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
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import {
  ADOPT_GOAL_MAX,
  ADOPT_TITLE_MAX,
  captainContract,
  type AdoptInput,
  type AdoptOptions,
  type AdoptResult,
} from "../contract/rpc.ts";
import { createValueStore, NO_INPUT } from "./collapsed-storage.ts";
import { taskUrl } from "./task-status.tsx";

export const ADOPT_LABEL = "Adopt into Captain…";
export const ADOPT_ICON = "UserRoundPlus";
const NEW_TASK = "new";
const TOUCH = "max-md:h-11 pointer-coarse:h-11";

type Role = AdoptInput["role"];
type CaptainOption = AdoptOptions["captains"][number];

export type AdoptData = {
  captains: ReadonlySet<string>;
  crewOf: Readonly<Record<string, string | null>>;
};

const NO_CREW: Readonly<Record<string, string | null>> = {};

export function useAdoptData({ threadIds }: PluginThreadActionDataInput): AdoptData | null {
  const read = useRpcQuery({ contract: captainContract, method: "captains", input: NO_INPUT });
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

export function adoptItem({
  thread,
  data,
}: Pick<
  PluginThreadActionItemInput<AdoptData | null>,
  "thread" | "data"
>): PluginThreadAction | null {
  if (!data || data.captains.size === 0 || data.captains.has(thread.id)) return null;
  const parent = thread.parentThreadId;
  const crewOfParent =
    parent !== null && data.captains.has(parent) && data.crewOf[thread.id] === parent;
  const disabledDetail =
    crewOfParent && data.captains.size === 1
      ? "Already a Captain's crew"
      : thread.archivedAt !== null
        ? "Archived"
        : null;
  if (disabledDetail !== null) {
    return {
      label: ADOPT_LABEL,
      detail: disabledDetail,
      icon: ADOPT_ICON,
      disabled: true,
      run: () => {},
    };
  }
  return {
    label: ADOPT_LABEL,
    ...(crewOfParent ? { detail: "Move to another Captain" } : {}),
    icon: ADOPT_ICON,
    run: () => openAdopt(thread.id),
  };
}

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
  if (target !== null) requestAnimationFrame(() => target.isConnected && target.focus());
};

export function AdoptOverlay() {
  const current = adoptRequest.use();
  if (current === null) return null;
  return <AdoptDialog key={current.opened} threadId={current.threadId} open={current.opened} />;
}

function AdoptDialog({ threadId, open }: { threadId: string; open: number }) {
  const options = useRpcQuery({
    contract: captainContract,
    method: "adoptOptions",
    input: { threadId, open },
  });
  const data = options.data;
  const only = data?.captains.length === 1 ? data.captains[0]?.name : undefined;
  return (
    <Dialog open onOpenChange={(isOpen) => !isOpen && closeAdopt()}>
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
          <>
            <Alert variant="destructive" role="alert">
              <AlertDescription>{options.error.message}</AlertDescription>
            </Alert>
            <DialogFooter>
              <Button variant="outline" className={TOUCH} onClick={() => void options.refetch()}>
                Retry
              </Button>
            </DialogFooter>
          </>
        ) : (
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
        )}
      </DialogContent>
    </Dialog>
  );
}

function defaultCaptain(options: AdoptOptions): CaptainOption | undefined {
  const others = options.captains.filter((captain) => captain.id !== options.current?.id);
  const pool = others.length > 0 ? others : options.captains;
  return (
    pool.find((captain) =>
      captain.repos.some((repo) => repo.bbProjectId === options.thread.projectId),
    ) ?? pool[0]
  );
}

function defaultRepo(captain: CaptainOption | undefined, projectId: string): string {
  return (
    captain?.repos.find((repo) => repo.bbProjectId === projectId)?.key ??
    captain?.repos[0]?.key ??
    ""
  );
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

function buildAdoptInput(
  captain: CaptainOption,
  threadId: string,
  task: string,
  title: string,
  repo: string,
  role: Role,
  goal: string,
  moveFrom: string | null,
): { input: AdoptInput; valid: boolean } {
  const creating = task === NEW_TASK;
  const picked = captain.tasks.find((each) => each.key === task);
  const free = creating
    ? title.trim() !== "" && repo !== ""
    : picked?.held.includes(role) === false;
  return {
    input: {
      captainId: captain.id,
      threadId,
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

function taskRows(captain: CaptainOption, options: AdoptOptions, role: Role): SelectRow[] {
  const label = roleLabel(options, role);
  const existing = captain.tasks.map((each): SelectRow => {
    const held = each.held.includes(role);
    return {
      value: each.key,
      label: `${each.key} · ${each.title}`,
      disabled: held,
      ...(held ? { note: `Has a live ${label} thread` } : {}),
    };
  });
  return [{ value: NEW_TASK, label: "New task from the thread's title" }, ...existing];
}

function submitLabel(pending: boolean, moving: boolean, captainName: string): string {
  if (pending) return moving ? "Moving…" : "Adopting…";
  return moving ? `Move to ${captainName}` : "Adopt";
}

function resolveCaptain(options: AdoptOptions, pickedId: string): CaptainOption | undefined {
  return options.captains.find((each) => each.id === pickedId) ?? defaultCaptain(options);
}

function captainSelectRows(captains: readonly CaptainOption[]): SelectRow[] {
  return captains.map((each) => ({ value: each.id, label: each.name }));
}

function AdoptForm({ options }: { options: AdoptOptions }) {
  const [pickedCaptain, setPickedCaptain] = useState(defaultCaptain(options)?.id ?? "");
  const captain = resolveCaptain(options, pickedCaptain);
  const [task, setTask] = useState(NEW_TASK);
  const [title, setTitle] = useState(options.thread.title.slice(0, ADOPT_TITLE_MAX));
  const [repo, setRepo] = useState(defaultRepo(captain, options.thread.projectId));
  const [role, setRole] = useState<Role>("implement");
  const [goal, setGoal] = useState("");
  const adopt = useRpcMutation({ contract: captainContract, method: "adopt" });
  const [submitted, setSubmitted] = useState<Submitted | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);

  if (captain === undefined) return <EmptyState message="No live Captain to adopt into." />;
  if (submitted?.result.ok === true) return <Adopted submitted={submitted} />;

  const multiCaptain = options.captains.length > 1;
  const moving = options.current?.id !== captain.id ? options.current : null;
  const { input, valid } = buildAdoptInput(
    captain,
    options.thread.id,
    task,
    title,
    repo,
    role,
    goal,
    moving?.id ?? null,
  );
  const ready = valid && !adopt.isPending;
  const blockers = submitted?.result.ok === false ? submitted.result.blockers : captain.blockers;

  const pickCaptain = (id: string) => {
    setPickedCaptain(id);
    setTask(NEW_TASK);
    setRepo(defaultRepo(resolveCaptain(options, id), options.thread.projectId));
    setSubmitted(null);
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setSubmitted(null);
    const sent = {
      captainId: captain.id,
      captain: captain.name,
      role: roleLabel(options, role),
      moved: moving !== null,
    };
    try {
      setSubmitted({ ...sent, result: await adopt.mutate(input) });
    } catch {
      // `adopt.error` renders in `Problems`.
    }
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void onSubmit(event)}>
      <fieldset disabled={adopt.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        {multiCaptain ? (
          <SelectField
            label="Captain"
            id="captain-adopt-captain"
            value={captain.id}
            onChange={pickCaptain}
            focusRef={first}
            rows={captainSelectRows(options.captains)}
          />
        ) : null}
        <SelectField
          label="Task"
          id="captain-adopt-task"
          value={task}
          onChange={setTask}
          focusRef={multiCaptain ? undefined : first}
          description={
            options.tasksError === null ? undefined : `Open tasks not listed: ${options.tasksError}`
          }
          rows={taskRows(captain, options, role)}
        />
        {task === NEW_TASK ? (
          <NewTaskFields
            captain={captain}
            title={title}
            repo={repo}
            onTitle={setTitle}
            onRepo={setRepo}
          />
        ) : null}
        <SelectField
          label="Role"
          id="captain-adopt-role"
          value={role}
          onChange={(next) => setRole(next as Role)}
          rows={options.roles}
        />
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
          {submitLabel(adopt.isPending, moving !== null, captain.name)}
        </Button>
      </DialogFooter>
    </form>
  );
}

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

function NewTaskFields({
  captain,
  title,
  repo,
  onTitle,
  onRepo,
}: {
  captain: CaptainOption;
  title: string;
  repo: string;
  onTitle: (value: string) => void;
  onRepo: (value: string) => void;
}) {
  return (
    <>
      <KitField className="min-w-0 gap-1.5">
        <FieldLabel htmlFor="captain-adopt-title">Title</FieldLabel>
        <Input
          id="captain-adopt-title"
          className={TOUCH}
          value={title}
          maxLength={ADOPT_TITLE_MAX}
          onChange={(event) => onTitle(event.target.value)}
        />
      </KitField>
      {captain.repos.length > 1 ? (
        <SelectField
          label="Repo"
          id="captain-adopt-repo"
          value={repo}
          onChange={onRepo}
          rows={captain.repos.map((each) => ({
            value: each.key,
            label: `${each.name} (${each.key})`,
          }))}
        />
      ) : null}
    </>
  );
}

export function adoptedDetail(detail: string): string[] {
  return detail
    .split("; ")
    .filter(Boolean)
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
