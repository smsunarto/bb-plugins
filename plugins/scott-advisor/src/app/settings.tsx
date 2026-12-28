/** Which model advises each agent. */
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders as useProviders,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  type ExperimentalProviderModelPickerValue,
  type PluginProvidersState,
} from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Item, ItemGroup } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import { advisorContract, type AdvisorModel } from "../shared/contract.ts";
import { defaultModel } from "../shared/defaults.ts";

type Provider = PluginProvidersState["providers"][number];

const NO_INPUT = {};
const ROW = "min-h-11 flex-wrap gap-x-3 gap-y-1 px-3";

/** Whether both run the same. The picker spells out the `default` tier that a model may leave out. */
const same = (a: AdvisorModel, b: ExperimentalProviderModelPickerValue) =>
  a.providerId === b.providerId &&
  a.model === b.model &&
  a.reasoningLevel === b.reasoningLevel &&
  (a.serviceTier ?? "default") === (b.serviceTier ?? "default");

export function AdvisorSettings() {
  const { providers } = useProviders();
  const models = useRpcQuery({ contract: advisorContract, method: "models", input: NO_INPUT });
  const save = useRpcMutation({
    contract: advisorContract,
    method: "setModel",
    optimistic: ({ providerId, model }, cache) =>
      cache.update("models", NO_INPUT, (current) => {
        const next = { ...current };
        if (model === null) delete next[providerId];
        else next[providerId] = model;
        return next;
      }),
  });
  // A failed save shows below, and the row goes back to what is stored.
  const set = (providerId: string, model: AdvisorModel | null) =>
    void save.mutate({ providerId, model }).catch(() => {});
  const problem = models.error ?? save.error;
  const ready = models.data !== undefined && providers.length > 0;
  return (
    <div data-bb-plugin="scott-advisor" className="flex flex-col gap-3">
      <ItemGroup asChild variant="divided">
        <ul aria-busy={!ready} className="m-0 list-none p-0">
          {ready
            ? providers
                .filter(({ id, available }) => available || models.data?.[id] !== undefined)
                .map((provider) => (
                  <AgentRow
                    key={provider.id}
                    provider={provider}
                    model={models.data?.[provider.id] ?? null}
                    onChange={(model) => set(provider.id, model)}
                  />
                ))
            : ["first", "second", "third"].map((row) => (
                <Item key={row} asChild size="row" className={ROW}>
                  <li>
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="ms-auto h-4 w-7 rounded-full" />
                  </li>
                </Item>
              ))}
        </ul>
      </ItemGroup>
      {problem === null ? null : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {models.error === null ? "Not saved" : "Not loaded"}: {problem.message}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function AgentRow({
  provider,
  model,
  onChange,
}: {
  provider: Provider;
  model: AdvisorModel | null;
  onChange: (model: AdvisorModel | null) => void;
}) {
  const name = provider.displayName;
  return (
    <Item asChild size="row" className={ROW}>
      <li>
        <ProviderIcon
          providerKind="agent"
          provider={provider}
          className="size-4 shrink-0"
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        {model === null ? null : (
          <ProviderModelPicker
            className="max-w-full max-md:min-h-11 pointer-coarse:min-h-11"
            align="end"
            value={model}
            onChange={(value) => {
              // The picker also reports a value it only normalized; saving that would pin a default.
              if (!same(model, value)) onChange(value);
            }}
          />
        )}
        <Switch
          checked={model !== null}
          aria-label={`Advisor for ${name}`}
          onCheckedChange={(on) => onChange(on ? defaultModel(provider.id) : null)}
        />
      </li>
    </Item>
  );
}
