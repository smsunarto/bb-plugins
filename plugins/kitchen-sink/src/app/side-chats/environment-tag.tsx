import {
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useEnvironment as useEnvironment,
  useEnvironmentProviders,
} from "@get-bb/plugin-sdk/app";
import type { ReactElement } from "react";

export interface EnvironmentTag {
  label: string;
  icon: ReactElement;
  /** The label is the machine's name, which bb shows when there is more than one machine. */
  isMachine: boolean;
}

/** An environment's name and icon as bb's thread composer shows them, null until they are known. */
export function useEnvironmentTag(environmentId: string | null): EnvironmentTag | null {
  const { status, environment } = useEnvironment(environmentId ?? "");
  const { providers } = useEnvironmentProviders();
  if (status !== "ready") return null;
  const { host } = environment;
  const working = environment.status === "ready" && environment.hostLifecycle === "active";
  if (working && host?.named) {
    return {
      label: host.name,
      isMachine: true,
      icon: host.machineProvider ? (
        <ProviderIcon
          providerKind="machine"
          provider={host.machineProvider}
          className="size-4 shrink-0"
          aria-hidden
        />
      ) : (
        <Icon name={host.icon} className="size-4 shrink-0" aria-hidden />
      ),
    };
  }
  const provider = providers.find((item) => item.id === environment.environmentProviderId);
  return {
    label: environment.label,
    isMachine: false,
    icon: (
      <Icon
        name={provider?.icon ?? host?.icon ?? "Folder"}
        fallback="Folder"
        className="size-4 shrink-0"
        aria-hidden
      />
    ),
  };
}
