import { useState } from "react";
import type { ReactElement } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";
import { cn } from "@bb-plugins/ui/utils";
import { SidebarList } from "@bb-plugins/ui/sidebar-list";
import { SidebarSlot } from "@bb-plugins/ui/sidebar-slot";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { FileGroups, FilesHeader, TEXT_START } from "./files-section.tsx";
import { queryClient } from "./query.ts";
import { readStored, writeStored } from "./stored.ts";
import { TasksSection } from "./tasks-section.tsx";

const SECTIONS = [
  { id: "files", label: "Files" },
  { id: "workflows", label: "Workflows" },
  { id: "tasks", label: "Tasks" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

const STORAGE_KEY = "dotfiles:sidebar-section";
const sectionOf = (id: string | null): SectionId | undefined =>
  SECTIONS.find((section) => section.id === id)?.id;

/** Files, Workflows, and Tasks behind one switcher. `page` is a phone's first page. */
function Sections({
  within,
  ...props
}: PluginNavPanelProps & { within: "sidebar" | "page" }): ReactElement {
  const [section, setSection] = useState(() => sectionOf(readStored(STORAGE_KEY)) ?? "files");
  const list = (
    <SidebarList aria-label="Dotfiles" within={within}>
      {section === "tasks" ? (
        <TasksSection />
      ) : (
        <FileGroups {...props} workflows={section === "workflows"} />
      )}
    </SidebarList>
  );

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={200}>
        <Tabs
          value={section}
          onValueChange={(value) => {
            const id = sectionOf(value);
            if (id === undefined) return;
            setSection(id);
            writeStored(STORAGE_KEY, id);
          }}
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            // No sidebar around the page says where text starts: 8px of page and a phone label's 12.
            within === "page" && "[--sidebar-content-start:20px]",
          )}
        >
          <div
            className={cn(
              "shrink-0 border-b border-border p-2",
              within === "sidebar" && TEXT_START,
            )}
          >
            <TabsList
              aria-label="Dotfiles sections"
              className="h-auto max-w-full flex-wrap max-md:grid max-md:w-full max-md:grid-cols-3"
            >
              {SECTIONS.map(({ id, label }) => (
                <TabsTrigger
                  key={id}
                  value={id}
                  className="px-2 py-1 text-xs max-md:h-11 max-md:pointer-coarse:px-3 pointer-coarse:min-h-11"
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent value={section} className="mt-0 flex min-h-0 flex-1 flex-col">
            {section !== "tasks" && <FilesHeader workflows={section === "workflows"} />}
            {within === "sidebar" ? (
              list
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-[max(1rem,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px)))] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {list}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

/** The left sidebar bb shows beside the Dotfiles page. */
export const DotfilesSidebar = (props: PluginNavPanelProps): ReactElement => (
  <SidebarSlot>
    <Sections {...props} within="sidebar" />
  </SidebarSlot>
);

/** A phone keeps the sidebar in a drawer, so its first page is the list itself. */
export const DotfilesHome = (props: PluginNavPanelProps): ReactElement => (
  <Sections {...props} within="page" />
);
