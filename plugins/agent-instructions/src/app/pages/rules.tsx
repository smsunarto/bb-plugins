import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useMemo, useState } from "react";
import { newRuleId } from "../../shared/rule-editor.ts";
import type { Conditions, Rule } from "../../shared/rules.ts";
import type { Targets } from "../../shared/targets.ts";
import {
  AgentIcon,
  machineIcon,
  modelAgent,
  modelName,
  ReadBy,
  type ModelEntry,
} from "../chips.tsx";
import { messageOf, useModels, useRuleChange, useRules, useTargetNames } from "../data.ts";
import { EditorFrame, useEditing, type SaveOutcome, type Stored } from "../editing.tsx";
import { ICON } from "../icons.tsx";
import { firstLine, Lines, LineSkeletons, sizeOf } from "../list.tsx";
import { Banner, Failed, ItemSkeleton, Missing, Pick, Search, Toolbar, useGo } from "../page.tsx";
import { NEW_RULE, subPathOf } from "../routes.ts";
import { AddButton } from "../sidebar.tsx";
import { TextBody } from "../text.tsx";
import { TokenField, type Token } from "../token-field.tsx";

const ANYONE = "anyone";
const STATES = [
  { value: "any", label: "Any state" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

export function RulesPage() {
  const rules = useRules();
  const targets = useTargetNames();
  const { models } = useModels(targets?.providers ?? []);
  const change = useRuleChange();
  const go = useGo();
  const [query, setQuery] = useState("");
  const [reader, setReader] = useState(ANYONE);
  const [state, setState] = useState("any");
  const wanted = query.trim().toLowerCase();
  const stored = rules.data?.rules ?? [];
  const shown = stored.filter(
    (rule) =>
      `${rule.name}\n${rule.instructions}`.toLowerCase().includes(wanted) &&
      (state === "any" || rule.enabled === (state === "on")) &&
      (reader === ANYONE ||
        rule.when.providers.length === 0 ||
        rule.when.providers.includes(reader)),
  );
  /** One at a time, each over the rule as it is now, so an edit elsewhere is not overwritten. */
  const each = async (
    keys: string[],
    make: (rule: Rule) => Parameters<typeof change.mutateAsync>[0],
  ) => {
    for (const key of keys) {
      const rule = stored.find(({ id }) => id === key);
      if (rule !== undefined) await change.mutateAsync(make(rule)).catch(() => undefined);
    }
  };
  const failed = change.error ?? (change.data?.outcome === "conflict" ? CHANGED : null);
  return (
    <>
      <Toolbar>
        <Search label="Search rules" value={query} onChange={setQuery} />
        <Pick
          label="Read by"
          className="max-md:hidden"
          value={reader}
          onChange={setReader}
          options={[
            { value: ANYONE, label: "Read by anyone" },
            ...(targets?.providers ?? []).map(({ id, name }) => ({
              value: id,
              label: name,
              icon: <AgentIcon id={id} />,
            })),
          ]}
        />
        <Pick
          label="State"
          className="max-md:hidden"
          value={state}
          onChange={setState}
          options={STATES}
        />
        <AddButton label="New" onClick={() => go({ page: "rule", id: NEW_RULE })} />
      </Toolbar>
      {failed !== null && (
        <div className="px-5 pb-3 max-md:px-4">
          <Failed error={messageOf(failed)} />
        </div>
      )}
      {rules.data === undefined ? (
        rules.isError ? (
          <div className="px-5 max-md:px-4">
            <Failed error={rules.error.message} retry={() => void rules.refetch()} />
          </div>
        ) : (
          <LineSkeletons readBy rows={8} />
        )
      ) : (
        <Lines
          icon={ICON.rule}
          noun="rule"
          readBy
          disabled={rules.data.readOnly === true}
          empty={stored.length === 0 ? "No rules yet." : "No rule matches."}
          lines={shown.map((rule) => ({
            key: rule.id,
            name: rule.name || "Untitled rule",
            says: firstLine(rule.instructions),
            route: { page: "rule", id: rule.id },
            size: sizeOf(rule.instructions.trim().length),
            on: rule.enabled,
            readBy: <ReadBy when={rule.when} targets={targets} models={models} />,
          }))}
          onToggle={(keys, enabled) =>
            each(keys, (rule) => ({ op: "save", previous: rule, rule: { ...rule, enabled } }))
          }
          onDelete={(keys) => each(keys, (rule) => ({ op: "delete", previous: rule }))}
        />
      )}
    </>
  );
}
const CHANGED = new Error("A rule changed since this list loaded. Try again.");

/** The parts of a rule its page edits; the title bar's switch saves by itself. */
type RuleText = Pick<Rule, "name" | "instructions" | "when">;

const EMPTY: RuleText = {
  name: "",
  instructions: "",
  when: { hosts: [], providers: [], models: [], projects: [] },
};
const textOf = ({ name, instructions, when }: RuleText): RuleText => ({ name, instructions, when });
const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);
const sameText = (a: RuleText, b: RuleText) =>
  a.name === b.name &&
  a.instructions === b.instructions &&
  (["hosts", "providers", "models", "projects"] as const).every((key) =>
    sameList(a.when[key], b.when[key]),
  );

export function RulePage({ id }: { id: string }) {
  const rules = useRules();
  const targets = useTargetNames();
  const { models, families } = useModels(targets?.providers ?? []);
  const change = useRuleChange();
  const go = useGo();
  const page = subPathOf({ page: "rule", id });
  const fresh = id === NEW_RULE;
  const rule = rules.data?.rules.find((entry) => entry.id === id);
  // A new rule keeps one id across tries, so a save that is retried can't make two.
  const [newId] = useState(newRuleId);
  const stored = useMemo<Stored<RuleText> | undefined>(
    () =>
      fresh
        ? { value: EMPTY, exists: false }
        : rules.data === undefined
          ? undefined
          : { value: rule === undefined ? EMPTY : textOf(rule), exists: rule !== undefined },
    [fresh, rule, rules.data],
  );
  const save = async (text: RuleText): Promise<SaveOutcome<RuleText>> => {
    const next: Rule = {
      id: fresh ? newId : id,
      enabled: rule?.enabled ?? true,
      ...text,
      name: text.name.trim(),
    };
    const { outcome } = await change.mutateAsync({
      op: "save",
      previous: rule ?? null,
      rule: next,
    });
    return outcome === "saved" ? { outcome, value: textOf(next) } : { outcome };
  };
  const editing = useEditing({
    page,
    label: rule?.name || (fresh ? "the new rule" : "this rule"),
    stored,
    same: sameText,
    save,
    onSaved: () => {
      if (fresh) go({ page: "rule", id: newId }, { replace: true });
    },
  });
  const { value } = editing;
  if (value === undefined || (!fresh && rule === undefined && !editing.dirty))
    return (
      <Missing list={rules} loading={<ItemSkeleton facts={4} fields />}>
        This rule was deleted. Recently deleted still has it.
      </Missing>
    );
  const readOnly = rules.data?.readOnly === true;
  const set = (part: Partial<RuleText>) => editing.set({ ...value, ...part });
  return (
    <EditorFrame
      editing={editing}
      path={`${value.name || "Untitled rule"}.md`}
      text={(text) => described(text, targets, models)}
      notice={
        readOnly && (
          <Banner tone="warning">
            <p>Nothing can be saved right now. Needs attention says why.</p>
          </Banner>
        )
      }
    >
      <input
        aria-label="Name"
        placeholder="Untitled rule"
        maxLength={80}
        disabled={readOnly}
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- a new rule starts at its name.
        autoFocus={fresh}
        value={value.name}
        title={value.name}
        onChange={(event) => set({ name: event.target.value })}
        className="h-8 w-full min-w-0 truncate bg-transparent text-2xl leading-8 font-semibold tracking-tight outline-none placeholder:text-muted-foreground max-md:h-11 max-md:text-xl"
      />
      <ConditionFields
        when={value.when}
        targets={targets}
        models={models}
        families={families}
        disabled={readOnly}
        onChange={(when) => set({ when })}
      />
      <TextBody
        id={page}
        label="What it says"
        value={value.instructions}
        onChange={(instructions) => set({ instructions })}
        onSave={editing.save}
        readOnly={readOnly}
        placeholder="What should agents do?"
      />
    </EditorFrame>
  );
}

/** A rule as text, so the diff shows its conditions changing too. */
function described(
  { name, instructions, when }: RuleText,
  targets: Targets | undefined,
  models: readonly ModelEntry[],
): string {
  const names = (ids: readonly string[], known: readonly { id: string; name: string }[] = []) =>
    ids.map((id) => known.find((target) => target.id === id)?.name ?? id).join(", ");
  const lines = [
    `Name: ${name || "Untitled rule"}`,
    `Agents: ${names(when.providers, targets?.providers) || "any"}`,
    `Machines: ${names(when.hosts, targets?.hosts) || "any"}`,
    `Projects: ${names(when.projects, targets?.projects) || "any"}`,
    `Models: ${when.models.map((entry) => modelName(entry, models)).join(", ") || "any"}`,
  ];
  return `${lines.join("\n")}\n\n${instructions.trim()}\n`;
}

function ConditionFields({
  when,
  targets,
  models,
  families,
  disabled,
  onChange,
}: {
  when: Conditions;
  targets: Targets | undefined;
  models: readonly ModelEntry[];
  families: readonly string[];
  disabled: boolean;
  onChange: (when: Conditions) => void;
}) {
  const agentIcon = (id: string | undefined) =>
    id === undefined ? (
      <Icon name="Brain" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    ) : (
      <AgentIcon id={id} />
    );
  const plain = (name: string) => (
    <Icon name={name} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  );
  const modelOptions = useMemo<Token[]>(
    () => [
      ...families.map((family) => ({
        value: family,
        label: modelName(family, models),
        icon: <AgentIcon id={modelAgent(family, models) ?? ""} />,
        note: "Every version",
      })),
      ...models
        .filter(({ id }, index) => models.findIndex((model) => model.id === id) === index)
        .map(({ id, name, provider }) => ({
          value: id,
          label: name,
          icon: <AgentIcon id={provider} />,
        })),
    ],
    [families, models],
  );
  /** bb always has a machine, so a list without one was not read and says nothing about an id. */
  const read = (targets?.hosts.length ?? 0) > 0;
  const gone = (id: string, icon: string): Token => ({
    value: id,
    label: targets === undefined ? "Loading" : id,
    icon: plain(icon),
    loading: targets === undefined,
    ...(read ? { note: "Unknown" } : {}),
  });
  return (
    <div className="flex flex-col rounded-lg border border-border px-3.5 max-md:rounded-none max-md:border-0 max-md:px-0">
      <TokenField
        label="Agents"
        empty="Any agent"
        disabled={disabled}
        value={when.providers}
        onChange={(providers) => onChange({ ...when, providers })}
        options={(targets?.providers ?? []).map(({ id, name }) => ({
          value: id,
          label: name,
          icon: agentIcon(id),
        }))}
        describe={(id) => gone(id, "Bot")}
      />
      <TokenField
        label="Machines"
        empty="Any machine"
        disabled={disabled}
        value={when.hosts}
        onChange={(hosts) => onChange({ ...when, hosts })}
        options={(targets?.hosts ?? []).map((host) => ({
          value: host.id,
          label: host.name,
          icon: plain(machineIcon(host)),
          note: host.connected ? undefined : "Offline",
        }))}
        describe={(id) => gone(id, "Laptop")}
      />
      <TokenField
        label="Projects"
        empty="Any project"
        disabled={disabled}
        value={when.projects}
        onChange={(projects) => onChange({ ...when, projects })}
        options={(targets?.projects ?? []).map(({ id, name }) => ({
          value: id,
          label: name,
          icon: plain(ICON.project),
        }))}
        describe={(id) => gone(id, ICON.project)}
      />
      <TokenField
        label="Models"
        empty="Any model"
        disabled={disabled}
        value={when.models}
        onChange={(entries) => onChange({ ...when, models: entries })}
        options={modelOptions}
        describe={(entry) => ({
          value: entry,
          label: modelName(entry, models),
          icon: agentIcon(modelAgent(entry, models)),
        })}
        // A model bb does not list yet can still be named; a pattern can't.
        free={(text) => (/^[\w.:/[\]-]+$/.test(text) ? text : null)}
      />
    </div>
  );
}
