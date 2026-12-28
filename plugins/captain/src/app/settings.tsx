import { Switch } from "@bb-plugins/ui/switch";
import { setLinearApp, useLinearApp, webShortcut } from "./task-url-link.tsx";
/**
 * Crew models: each dispatched role's model ladder, in Captain's settings.
 * Each rung's provider, model and reasoning come from bb's own picker, so the
 * choices are what the provider lists. A rung bb does not list keeps its model
 * and says so. Shared edits wait for Apply.
 */
import {
  experimental_Icon as Icon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  LADDER_ROLES,
  MAX_RUNGS,
  rungLabel,
  type LadderRole,
  type Rung,
} from "../contract/ladder.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { ErrorAlert, StillSkeleton } from "./banner-dismiss.tsx";
import { TOUCH_ROW } from "./banner-tokens.ts";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";

/** A phone or touch screen gets 44px targets, Apple's minimum. */
const TOUCH = "max-md:size-11 pointer-coarse:size-11";
const RUNG_ROW = "flex-wrap gap-x-2 gap-y-1 @xl:flex-nowrap";
const PICKER_COLUMN = "order-3 min-w-0 basis-full @xl:order-2 @xl:flex-1 @xl:basis-auto";

type RoleLadder = {
  role: LadderRole;
  label: string;
  rungs: Rung[];
  custom: boolean;
  defaults: Rung[];
};

export function CrewModelsSettings() {
  const ladders = useCaptainQuery("ladders", NO_INPUT);
  const problem = useCaptainQuery("linearProblem", NO_INPUT).data ?? null;
  const save = useCaptainMutation("setLadder", ({ role, rungs }, cache) => {
    cache.update("ladders", NO_INPUT, (current) => ({
      ...current,
      roles: current.roles.map((entry) =>
        entry.role === role
          ? { ...entry, rungs: rungs ?? entry.defaults, custom: rungs !== null }
          : entry,
      ),
    }));
  });
  const [draft, setDraft] = useState<Partial<Record<LadderRole, Rung[] | null>>>({});
  const clear = (role: LadderRole, submitted: Rung[] | null) =>
    setDraft((d) => {
      if (d[role] !== submitted) return d;
      const next = { ...d };
      delete next[role];
      return next;
    });
  return (
    <div
      className="flex flex-col gap-5"
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      aria-busy={ladders.data === undefined && ladders.error === null}
    >
      <p data-captain-prose="" className="max-w-prose text-sm text-muted-foreground">
        Crew start on the first rung that can start now: Claude Code and Codex rungs need a ready
        Account Pooler account, and every rung's provider must be available and take the role's
        permission mode. A crew thread that hits a rate limit or quota before it reports restarts on
        the next rung.
      </p>
      {problem === null ? null : (
        <ErrorAlert role="alert" descriptionClassName="wrap-anywhere">
          {problem.reason}. To go on: {problem.fix}.
        </ErrorAlert>
      )}
      {ladders.data === undefined ? (
        ladders.error === null ? (
          LADDER_ROLES.map((role) => <RoleSkeleton key={role} />)
        ) : problem !== null ? null : (
          <ErrorAlert descriptionClassName="">
            Ladders not loaded: {ladders.error.message}
          </ErrorAlert>
        )
      ) : (
        <>
          {ladders.data.roles.map((entry) => {
            const role = entry.role,
              rungs = draft[role];
            const pending = save.pendingInputs.some((input) => input.role === role);
            return (
              <div key={role} className="flex min-w-0 flex-col gap-2">
                <RoleSection
                  ladder={
                    rungs === undefined
                      ? entry
                      : { ...entry, rungs: rungs ?? entry.defaults, custom: rungs !== null }
                  }
                  edited={rungs !== undefined}
                  onChange={(update) =>
                    setDraft((d) => {
                      const now = d[role] === undefined ? entry.rungs : (d[role] ?? entry.defaults);
                      return { ...d, [role]: update && update(now) };
                    })
                  }
                />
                {rungs !== undefined ? (
                  <>
                    <span className="truncate text-sm">Affected Captains</span>
                    {ladders.data?.affectedCaptains?.map(({ name, threadId }) => (
                      <span
                        key={threadId}
                        className="truncate text-sm"
                        title={name + " · " + threadId}
                      >
                        {name} · {threadId}
                      </span>
                    ))}
                    <div className="flex gap-2">
                      <Button
                        disabled={pending || !ladders.data?.affectedCaptains}
                        className={TOUCH_ROW}
                        onClick={() =>
                          void save
                            .mutate({ role, rungs })
                            .then(() => clear(role, rungs))
                            .catch(() => {})
                        }
                      >
                        Apply
                      </Button>
                      <Button
                        variant="ghost"
                        className={TOUCH_ROW}
                        disabled={pending}
                        onClick={() => clear(role, rungs)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </>
                ) : null}
              </div>
            );
          })}
          {save.error === null ? null : (
            <ErrorAlert descriptionClassName="">Not saved: {save.error.message}</ErrorAlert>
          )}
        </>
      )}
    </div>
  );
}

/** The default ladder has two rungs. Let the real row layout decide whether
 * the picker sits beside the actions or below them while settings load. */
function RoleSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2">
      <StillSkeleton className="h-5 w-32" />
      <ItemGroup variant="divided" className="@container">
        {["primary", "fallback"].map((slot) => (
          <Item key={slot} size="row" className={RUNG_ROW}>
            <StillSkeleton className="w-14 h-4" />
            <div className={PICKER_COLUMN}>
              <StillSkeleton className={`h-8 w-40 max-w-full ${TOUCH_ROW}`} />
            </div>
            <StillSkeleton className={`order-2 ml-auto h-8 w-24 @xl:order-3 ${TOUCH_ROW}`} />
          </Item>
        ))}
      </ItemGroup>
      <StillSkeleton className={`h-8 w-24 ${TOUCH_ROW}`} />
    </div>
  );
}

function RoleSection(props: {
  ladder: RoleLadder;
  /** The ladder shown is a draft that waits for Apply. */
  edited: boolean;
  /** Edit the rungs as they are now, not as last drawn: two rows can settle at once. Null is the default. */
  onChange: (update: ((rungs: Rung[]) => Rung[]) | null) => void;
}) {
  const { ladder, edited, onChange } = props;
  const { rungs } = ladder;
  /** What bb's picker shows in place of each rung bb does not list, by `rungKey`. */
  const [substitutes, setSubstitutes] = useState<Record<string, Rung | undefined>>({});
  /** The rungs a person picked in this draft: bb may still settle their reasoning level or tier. */
  const picked = useRef(new WeakSet<Rung>());
  useEffect(() => {
    if (!edited) picked.current = new WeakSet();
  }, [edited]);
  const move = (from: number, to: number) =>
    onChange((now) => {
      const next = [...now];
      next.splice(to, 0, ...next.splice(from, 1));
      return next;
    });
  return (
    <section className="flex flex-col gap-2" aria-label={`${ladder.label} ladder`}>
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">{ladder.label}</h3>
        <Badge variant="outline">{ladder.custom ? "custom" : "default"}</Badge>
        {ladder.custom ? (
          <Button
            variant="ghost"
            size="sm"
            className={`ml-auto ${TOUCH_ROW}`}
            onClick={() => onChange(null)}
          >
            Reset to default
          </Button>
        ) : null}
      </header>
      <ItemGroup variant="divided" className="@container">
        {rungs.map((rung, index) => (
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, react/no-array-index-key -- ItemGroup is a div with role="list", which cannot hold an <li>; a rung is its position in the ladder, so the index is its identity.
          <Item key={index} role="listitem" size="row" className={RUNG_ROW}>
            <span className="order-1 w-14 shrink-0 text-xs text-muted-foreground tabular-nums">
              Rung {index + 1}
            </span>
            <RungModel
              rung={rung}
              name={`rung ${index + 1}`}
              picked={picked}
              substitute={substitutes[rungKey(rung)]}
              onSubstitute={(substitute) =>
                setSubstitutes((all) => ({ ...all, [rungKey(rung)]: substitute }))
              }
              onPick={(next) => {
                picked.current.add(next);
                setSubstitutes((all) => ({ ...all, [rungKey(next)]: undefined }));
                onChange((now) =>
                  now.map((entry, at) =>
                    at === index && rungKey(entry) === rungKey(rung) ? next : entry,
                  ),
                );
              }}
            />
            <div className="order-2 ml-auto flex shrink-0 items-center @xl:order-3">
              {[
                {
                  icon: "ChevronUp",
                  label: `Move rung ${index + 1} up`,
                  disabled: index === 0,
                  onClick: () => move(index, index - 1),
                },
                {
                  icon: "ChevronDown",
                  label: `Move rung ${index + 1} down`,
                  disabled: index === rungs.length - 1,
                  onClick: () => move(index, index + 1),
                },
                {
                  icon: "X",
                  label: `Remove rung ${index + 1}`,
                  disabled: rungs.length === 1,
                  onClick: () => onChange((now) => now.filter((_, at) => at !== index)),
                },
              ].map((action) => (
                <Button
                  key={action.icon}
                  variant="ghost"
                  size="icon"
                  className={TOUCH}
                  aria-label={action.label}
                  disabled={action.disabled}
                  onClick={action.onClick}
                >
                  <Icon name={action.icon} aria-hidden />
                </Button>
              ))}
            </div>
          </Item>
        ))}
      </ItemGroup>
      <Button
        variant="outline"
        size="sm"
        className={`self-start ${TOUCH_ROW}`}
        disabled={rungs.length >= MAX_RUNGS}
        onClick={() => {
          const last = rungs.at(-1);
          // A new rung starts on something bb's picker can show.
          if (last === undefined) return;
          const added = { ...(substitutes[rungKey(last)] ?? last) };
          if (picked.current.has(last)) picked.current.add(added);
          onChange((now) => [...now, added]);
        }}
      >
        <Icon name="Plus" aria-hidden />
        Add rung
      </Button>
    </section>
  );
}

/**
 * A rung's model: bb's picker, or for a rung bb does not list, its own name and a way to replace it.
 *
 * bb's picker shows another in place of what it does not list, and reports that just as it reports
 * a person's pick. So each report is put to `OwnReport`: what bb reports by itself leaves the rung
 * as it is, and the row says so until the rung changes or the settings are opened again.
 */
function RungModel(props: {
  rung: Rung;
  name: string;
  picked: { current: WeakSet<Rung> };
  substitute: Rung | undefined;
  onSubstitute: (substitute: Rung) => void;
  onPick: (rung: Rung) => void;
}) {
  const { rung, name, picked, substitute, onSubstitute, onPick } = props;
  const key = rungKey(rung);
  const value = useMemo(() => toPicker(rung), [rung]);
  const column = useRef<HTMLDivElement>(null);
  /** A report on the rung `key` that waits to be settled. */
  const [ask, setAsk] = useState<{ key: string; next: Rung } | null>(null);
  // Cancel, a move or another tab put another rung here.
  if (ask !== null && ask.key !== key) setAsk(null);
  const onReport = useCallback(
    (reported: ExperimentalProviderModelPickerValue) => {
      const next = fromPicker(reported);
      // bb adds the `default` tier, which a rung leaves out.
      if (rungKey(next) !== key) setAsk({ key, next });
    },
    [key],
  );
  const unlisted = substitute !== undefined;
  // Replace leaves with the press. Its place is taken by the picker, and so is the focus.
  const replaced = useRef(false);
  useLayoutEffect(() => {
    if (unlisted || !replaced.current) return;
    replaced.current = false;
    column.current?.querySelector("button")?.focus();
  }, [unlisted]);
  return (
    <div ref={column} className={PICKER_COLUMN}>
      {substitute === undefined ? (
        <ProviderModelPicker
          className={`max-w-full ${TOUCH_ROW}`}
          value={value}
          onChange={onReport}
        />
      ) : (
        <div className="flex flex-col gap-1 ps-1" data-captain-unlisted="">
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-sm" title={rungLabel(rung)}>
              {rung.model}{" "}
              <span className="text-muted-foreground">
                {[rung.reasoningLevel, rung.serviceTier].filter(Boolean).join(" ")}
              </span>
            </span>
            <Button
              variant="outline"
              size="sm"
              className={`shrink-0 ${TOUCH_ROW}`}
              aria-label={`Replace ${name} with ${rungLabel(substitute)}`}
              onClick={() => {
                replaced.current = true;
                onPick(substitute);
              }}
            >
              Replace
            </Button>
          </div>
          <p data-captain-prose="" className="m-0 pb-1 text-xs text-muted-foreground wrap-anywhere">
            {unlistedReason(rung, substitute)}. Captain keeps it until you replace it.
          </p>
        </div>
      )}
      {ask === null ? null : (
        <OwnReport
          key={ask.key + rungKey(ask.next)}
          rung={rung}
          onAnswer={(own) => {
            setAsk((current) => (current === ask ? null : current));
            if (own === undefined) onPick(ask.next);
            else if (
              picked.current.has(rung) &&
              own.providerId === rung.providerId &&
              own.model === rung.model
            )
              onPick(own);
            else onSubstitute(own);
          }}
        />
      )}
    </div>
  );
}

/**
 * What bb's picker reports on `rung` where nobody can pick: hidden, over the same model list.
 * React runs a child's effects before its parent's, so the report is there in the first round; the
 * second leaves room for a picker that reports one render late.
 */
function OwnReport({ rung, onAnswer }: { rung: Rung; onAnswer: (own: Rung | undefined) => void }) {
  const own = useRef<Rung | undefined>(undefined);
  const [round, setRound] = useState(1);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the round is what is waited for
    if (round === 1) setRound(2);
    else onAnswer(own.current);
    // oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- one answer
  }, [round]);
  return (
    <div hidden className="hidden">
      <ProviderModelPicker
        value={toPicker(rung)}
        onChange={(reported) => {
          const settled = fromPicker(reported);
          if (rungKey(settled) !== rungKey(rung)) own.current = settled;
        }}
      />
    </div>
  );
}

/** What of a rung bb does not list, read from what its picker would put in its place. */
function unlistedReason(rung: Rung, substitute: Rung): string {
  if (substitute.providerId !== rung.providerId)
    return `bb does not list the provider ${rung.providerId}`;
  if (substitute.model !== rung.model) return `Not in bb's list of ${rung.providerId} models`;
  if (substitute.reasoningLevel !== rung.reasoningLevel)
    return `bb does not list ${rung.reasoningLevel} reasoning for this model`;
  return `bb does not list the ${rung.serviceTier ?? "default"} tier for this model`;
}

const toPicker = (r: Rung) =>
  ({
    providerId: r.providerId,
    model: r.model,
    reasoningLevel: r.reasoningLevel,
    ...(r.serviceTier === undefined ? {} : { serviceTier: r.serviceTier }),
  }) as ExperimentalProviderModelPickerValue;

/** One string per rung, to compare and look rungs up by. */
const rungKey = (r: Rung) =>
  JSON.stringify([r.providerId, r.model, r.reasoningLevel, r.serviceTier ?? null]);

const fromPicker = (v: ExperimentalProviderModelPickerValue): Rung => ({
  providerId: v.providerId,
  model: v.model,
  reasoningLevel: v.reasoningLevel,
  ...(v.serviceTier && v.serviceTier !== "default" ? { serviceTier: v.serviceTier } : {}),
});

export function TaskLinkSettings() {
  const enabled = useLinearApp();
  const label = "Open tasks in the Linear app";
  return (
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      className="flex min-w-0 items-center gap-3"
    >
      <div className="min-w-0 flex-1 text-sm">
        <div className="truncate font-medium" title={label}>
          {label}
        </div>
        <p data-captain-prose="" className="text-muted-foreground">
          {webShortcut()} for web, or turn this off to always use the browser on this device.
        </p>
      </div>
      <span className="inline-flex size-11 shrink-0 items-center justify-center">
        <Switch
          aria-label={label}
          checked={enabled}
          onCheckedChange={setLinearApp}
          className="relative after:absolute after:-inset-x-2.5 after:-inset-y-4"
        />
      </span>
    </div>
  );
}
