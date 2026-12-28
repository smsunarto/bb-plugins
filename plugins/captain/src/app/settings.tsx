import { Switch } from "@bb-plugins/ui/switch";
import { setLinearApp, useLinearApp, webShortcut } from "./task-url-link.tsx";
/**
 * Crew models: each dispatched role's model ladder, in Captain's settings.
 * Each rung's provider, model and reasoning come from bb's own picker, so the
 * choices are what the provider lists. Shared edits wait for Apply.
 */
import {
  experimental_Icon as Icon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { LADDER_ROLES, MAX_RUNGS, type LadderRole, type Rung } from "../contract/ladder.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { ErrorAlert, StillSkeleton } from "./banner-dismiss.tsx";
import { TOUCH_ROW } from "./banner-tokens.ts";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";

/** A phone or touch screen gets 44px targets, Apple's minimum. */
const TOUCH = "max-md:size-11 pointer-coarse:size-11";
const RUNG_ROW = "flex-wrap gap-x-2 gap-y-1";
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
  const write = (role: LadderRole, rungs: Rung[] | null) =>
    setDraft((d) => ({ ...d, [role]: rungs }));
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
                  onChange={write}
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
  onChange: (role: LadderRole, rungs: Rung[] | null) => void;
}) {
  const { ladder, onChange } = props;
  const { role, rungs } = ladder;
  const set = (next: Rung[]) => onChange(role, next);
  const move = (from: number, to: number) => {
    const next = [...rungs];
    const [rung] = next.splice(from, 1);
    if (rung === undefined) return;
    next.splice(to, 0, rung);
    set(next);
  };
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
            onClick={() => onChange(role, null)}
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
            <div className={PICKER_COLUMN}>
              <ProviderModelPicker
                className={`max-w-full ${TOUCH_ROW}`}
                value={toPicker(rung)}
                onChange={(value) => {
                  const next = fromPicker(value);
                  // The picker re-emits a value it normalized, such as an ACP provider's
                  // `default` tier, which `fromPicker` drops: saving that loops forever.
                  if (sameRung(next, rung)) return;
                  set(rungs.map((entry, at) => (at === index ? next : entry)));
                }}
              />
            </div>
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
                  onClick: () => set(rungs.filter((_, at) => at !== index)),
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
          if (last !== undefined) set([...rungs, { ...last }]);
        }}
      >
        <Icon name="Plus" aria-hidden />
        Add rung
      </Button>
    </section>
  );
}

const toPicker = (r: Rung) =>
  ({
    providerId: r.providerId,
    model: r.model,
    reasoningLevel: r.reasoningLevel,
    ...(r.serviceTier === undefined ? {} : { serviceTier: r.serviceTier }),
  }) as ExperimentalProviderModelPickerValue;

const sameRung = (a: Rung, b: Rung) =>
  a.providerId === b.providerId &&
  a.model === b.model &&
  a.reasoningLevel === b.reasoningLevel &&
  a.serviceTier === b.serviceTier;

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
