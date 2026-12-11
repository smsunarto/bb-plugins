import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type SidebarMachine = Pick<NonNullable<PluginSidebarThread["host"]>, "id" | "name">;
