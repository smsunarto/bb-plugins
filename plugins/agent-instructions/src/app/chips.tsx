import {
  experimental_Icon as Icon,
  experimental_machineIconName as machineIconName,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
} from "@get-bb/plugin-sdk/app";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Fragment, type ReactNode } from "react";
import type { Conditions } from "../shared/rules.ts";
import type { HostTarget, Targets } from "../shared/targets.ts";
import { cn } from "../../lib/utils.ts";
import { Hint } from "./hint.tsx";
import { ICON } from "./icons.tsx";

/** One agent's mark. */
export function AgentIcon({ id, className }: { id: string; className?: string }) {
  const { providers } = useProviders();
  const provider = providers.find((entry) => entry.id === id) ?? { id };
  return (
    <ProviderIcon
      providerKind="agent"
      provider={provider}
      fallback="Bot"
      aria-hidden
      className={cn("size-3.5 shrink-0", className)}
    />
  );
}

export const machineIcon = (host: Pick<HostTarget, "kind" | "os"> | undefined): string =>
  host === undefined ? "Laptop" : machineIconName({ kind: host.kind, os: host.os });

const CIRCLE =
  "flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-background";

/** A circle that holds only an icon; its name shows on hover. */
function Round({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Hint label={label}>
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- it holds an icon, not a picture. */}
      <span role="img" aria-label={label} className={cn(CIRCLE, className)}>
        {children}
      </span>
    </Hint>
  );
}

const STACKED = 4;

export function AgentStack({ agents }: { agents: readonly { id: string; name: string }[] }) {
  const shown = agents.length > STACKED + 1 ? agents.slice(0, STACKED) : agents;
  const rest = agents.slice(shown.length);
  return (
    <span className="flex shrink-0">
      {shown.map(({ id, name }, index) => (
        <Round key={id} label={name} className={index > 0 ? "-ml-1.5" : undefined}>
          <AgentIcon id={id} />
        </Round>
      ))}
      {rest.length > 0 && (
        <Round label={rest.map(({ name }) => name).join(", ")} className="-ml-1.5 text-[10px]">
          +{rest.length}
        </Round>
      )}
    </span>
  );
}

/** An outlined tag: an icon and one short name. */
export function Chip({
  icon,
  children,
  note,
  tone,
  className,
}: {
  icon: ReactNode;
  children: string;
  note?: string;
  tone?: "warning" | undefined;
  className?: string;
}) {
  return (
    <span
      title={note === undefined ? children : `${children}, ${note}`}
      className={cn(
        "inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-2 text-xs text-foreground",
        tone === "warning" && "border-warning/40 text-warning-text",
        className,
      )}
    >
      <span className="flex shrink-0 items-center text-muted-foreground">{icon}</span>
      <span className="truncate">{children}</span>
      {note !== undefined && <span className="shrink-0 text-muted-foreground">{note}</span>}
    </span>
  );
}

export const IconChip = ({
  name,
  ...props
}: { name: string } & Omit<Parameters<typeof Chip>[0], "icon">) => (
  <Chip icon={<Icon name={name} className="size-3" aria-hidden />} {...props} />
);

/** A chip whose name is loading. */
export const LoadingChip = () => <Skeleton className="h-6 w-20 max-w-full" />;

export function MachineChip({ host, name }: { host: HostTarget | undefined; name: string }) {
  return (
    <IconChip name={machineIcon(host)} {...(host?.connected === false ? { note: "Offline" } : {})}>
      {name}
    </IconChip>
  );
}

export const Universal = ({ named = false }: { named?: boolean }) =>
  named ? (
    <IconChip name={ICON.everyone}>Universal</IconChip>
  ) : (
    <Round label="Universal">
      <Icon name={ICON.everyone} className="size-3.5 text-muted-foreground" aria-hidden />
    </Round>
  );

/** `claude-opus-5-6` as its display name; a family word gets a capital. */
export function modelName(entry: string, models: readonly { id: string; name: string }[]): string {
  const known = models.find(({ id }) => id.toLowerCase() === entry.toLowerCase());
  if (known !== undefined) return known.name;
  return /^[a-z]+$/.test(entry) ? entry[0]!.toUpperCase() + entry.slice(1) : entry;
}

export type ModelEntry = { id: string; name: string; provider: string };

/** The agent a model or a family belongs to, for its mark. */
export const modelAgent = (entry: string, models: readonly ModelEntry[]): string | undefined =>
  models.find(
    ({ id }) =>
      id
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .includes(entry.toLowerCase()) || id === entry,
  )?.provider;

const nameOf = (id: string, known: readonly { id: string; name: string }[] | undefined) =>
  known?.find((target) => target.id === id)?.name ?? id;

/** Everything a rule's conditions name, as chips, agents first. */
export function conditionChips(
  when: Conditions,
  targets: Targets | undefined,
  models: readonly ModelEntry[],
): { key: string; node: ReactNode; named: ReactNode }[] {
  const chips: { key: string; node: ReactNode; named: ReactNode }[] = [];
  if (when.providers.length > 0) {
    const agents = when.providers.map((id) => ({ id, name: nameOf(id, targets?.providers) }));
    chips.push({
      key: "agents",
      node: <AgentStack agents={agents} />,
      named: agents.map(({ id, name }) => (
        <Chip key={id} icon={<AgentIcon id={id} className="size-3" />}>
          {name}
        </Chip>
      )),
    });
  }
  const plain = (key: string, node: ReactNode) => chips.push({ key, node, named: node });
  for (const id of when.hosts)
    plain(
      id,
      <MachineChip
        host={targets?.hosts.find((host) => host.id === id)}
        name={nameOf(id, targets?.hosts)}
      />,
    );
  for (const id of when.projects)
    plain(id, <IconChip name={ICON.project}>{nameOf(id, targets?.projects)}</IconChip>);
  for (const entry of when.models) {
    const agent = modelAgent(entry, models);
    plain(
      entry,
      <Chip
        icon={
          agent === undefined ? (
            <Icon name="Brain" className="size-3" aria-hidden />
          ) : (
            <AgentIcon id={agent} className="size-3" />
          )
        }
      >
        {modelName(entry, models)}
      </Chip>,
    );
  }
  return chips;
}

/** Who reads a rule: a globe for everyone, else its conditions, with the rest behind `+N`. */
export function ReadBy({
  when,
  targets,
  models,
  max = 2,
}: {
  when: Conditions;
  /** Undefined while the names load. */
  targets: Targets | undefined;
  models: readonly ModelEntry[];
  max?: number;
}) {
  if (targets === undefined && when.hosts.length + when.providers.length + when.projects.length > 0)
    return <LoadingChip />;
  const chips = conditionChips(when, targets, models);
  if (chips.length === 0) return <Universal />;
  const rest = chips.length - max;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {chips.slice(0, max).map(({ key, node }) => (
        <Fragment key={key}>{node}</Fragment>
      ))}
      {rest > 0 && (
        <Popover>
          <PopoverTrigger
            aria-label={`${rest} more. Show who reads this`}
            onClick={(event) => event.stopPropagation()}
            className="relative z-10 flex h-6 shrink-0 cursor-pointer items-center rounded-md bg-muted px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:min-w-11 max-md:justify-center"
          >
            +{rest}
          </PopoverTrigger>
          <PopoverContent className="flex w-auto max-w-80 flex-wrap gap-1.5 p-3">
            {chips.map(({ key, named }) => (
              <Fragment key={key}>{named}</Fragment>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </span>
  );
}
