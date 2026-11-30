import { useMemo, useState, type ReactNode } from "react";
import type { Folder, Preset, Project, SidebarProjectSummary, Task } from "../shared/contract.js";
import { useTasksRpc } from "./data.js";
import type { TasksRoute } from "./routes.js";
import { PresetDialog, savePresetDraft } from "../views/manage/preset-dialog.js";
import { Icon } from "@bb-plugins/ui/icon";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Separator } from "@bb-plugins/ui/separator";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Hint } from "../components/hint.js";
import { cn } from "@/lib/utils";

interface SidebarRowProps {
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
  title?: string;
}

function SidebarRow({ active, onClick, children, title }: SidebarRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:h-11",
        "cursor-pointer",
        active ? "bg-sidebar-accent font-medium text-foreground" : "text-muted-foreground",
        !active && "hover:bg-state-hover hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <div className="mt-5 flex items-center gap-1 px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">
      {label}
    </div>
  );
}

function ProjectIcon({ color }: { color: string }) {
  return (
    <span aria-hidden className="inline-flex size-4 shrink-0 items-center" style={{ color }}>
      <Icon name="Folder" className="size-3.5" />
    </span>
  );
}

function WorkingDot() {
  return (
    <span
      aria-hidden
      className="size-1.5 shrink-0 animate-pulse rounded-full bg-success motion-reduce:animate-none"
    />
  );
}

function RowCount({ value }: { value: number }) {
  return <span className="ml-auto text-2xs tabular-nums text-muted-foreground">{value}</span>;
}

function ProjectRow({
  project,
  summary,
  active,
  onClick,
}: {
  project: Project;
  summary: SidebarProjectSummary | undefined;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <SidebarRow active={active} onClick={onClick} title={project.name}>
      <ProjectIcon color={project.color} />
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {summary && summary.activeAgentCount > 0 ? <WorkingDot /> : null}
      {summary ? <RowCount value={summary.taskCount} /> : null}
    </SidebarRow>
  );
}

function SidebarSkeleton() {
  return (
    <DelayedLoading>
      <div className="flex flex-col gap-2 px-2 pt-2">
        {["w-3/4", "w-2/3", "w-4/5", "w-3/5", "w-2/3"].map((width, index) => (
          <div className="flex h-7 items-center gap-2 px-2" key={index}>
            <Skeleton className="size-3 rounded-sm" />
            <Skeleton className={cn("h-3", width)} />
          </div>
        ))}
      </div>
    </DelayedLoading>
  );
}

interface TasksSidebarProps {
  route: TasksRoute;
  folders: Folder[] | undefined;
  projects: Project[] | undefined;
  summaries: SidebarProjectSummary[] | undefined;
  presets: Preset[] | undefined;
  activeTasks: Task[] | undefined;
  isLoading: boolean;
  onNavigate: (route: TasksRoute) => void;
  onNewProject: () => void;
}

export function TasksSidebar({
  route,
  folders,
  projects,
  summaries,
  presets,
  activeTasks,
  isLoading,
  onNavigate,
  onNewProject,
}: TasksSidebarProps) {
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(new Set());
  const rpc = useTasksRpc();
  const [presetDialog, setPresetDialog] = useState<{
    key: number;
    editing: Preset | null;
  } | null>(null);
  const summaryByProject = useMemo(
    () => new Map((summaries ?? []).map((entry) => [entry.projectId, entry])),
    [summaries],
  );
  const totalTasks = useMemo(
    () => (summaries ?? []).reduce((sum, entry) => sum + entry.taskCount, 0),
    [summaries],
  );
  const activeProjectId = route.kind === "project" ? route.projectId : null;
  const openProject = (projectId: string) => onNavigate({ kind: "project", projectId, view: null });
  const toggleFolder = (folderId: string) =>
    setCollapsedFolders((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });

  const rootFolders = (folders ?? []).filter((f) => f.parentFolderId === null);
  const childFolders = (folders ?? []).filter((f) => f.parentFolderId !== null);
  const knownFolderIds = new Set((folders ?? []).map((f) => f.id));
  const ungrouped = (projects ?? []).filter(
    (p) => p.folderId === null || !knownFolderIds.has(p.folderId),
  );

  const renderFolder = (folder: Folder, indent: boolean) => {
    const collapsed = collapsedFolders.has(folder.id);
    const folderProjects = (projects ?? []).filter((p) => p.folderId === folder.id);
    const children = childFolders.filter((f) => f.parentFolderId === folder.id);
    return (
      <Collapsible
        key={folder.id}
        open={!collapsed}
        onOpenChange={() => toggleFolder(folder.id)}
        className={cn(indent && "pl-3")}
      >
        <CollapsibleTrigger className="group mt-3 flex min-h-7 w-full items-center gap-1.5 rounded-md px-2 text-xs font-semibold text-muted-foreground hover:text-foreground max-md:pointer-coarse:min-h-11">
          <Icon
            name="ChevronDown"
            className="size-3 transition-transform group-data-[state=closed]:-rotate-90"
          />
          {folder.name}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col">
          {folderProjects.map((project) => (
            <ProjectRow
              key={project.id}
              project={project}
              summary={summaryByProject.get(project.id)}
              active={activeProjectId === project.id}
              onClick={() => openProject(project.id)}
            />
          ))}
          {!indent ? children.map((child) => renderFolder(child, true)) : null}
        </CollapsibleContent>
      </Collapsible>
    );
  };

  return (
    <div data-bb-plugin="scott-tasks" className="flex h-full min-h-0 flex-col bg-sidebar">
      <nav className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <SectionHeader label="Workspace" />
        <div className="flex flex-col">
          <SidebarRow active={route.kind === "all"} onClick={() => onNavigate({ kind: "all" })}>
            <Icon name="ListView" className="size-3.5 shrink-0" />
            <span className="flex-1">All tasks</span>
            {summaries ? <RowCount value={totalTasks} /> : null}
          </SidebarRow>
          <SidebarRow
            active={route.kind === "active"}
            onClick={() => onNavigate({ kind: "active" })}
          >
            <Icon name="Zap" className="size-3.5 shrink-0" />
            <span className="flex-1">Active</span>
            {activeTasks && activeTasks.length > 0 ? <WorkingDot /> : null}
            {activeTasks ? <RowCount value={activeTasks.length} /> : null}
          </SidebarRow>
          <SidebarRow
            active={route.kind === "backlog"}
            onClick={() => onNavigate({ kind: "backlog" })}
          >
            <Icon name="Circle" className="size-3.5 shrink-0" />
            <span className="flex-1">Backlog</span>
          </SidebarRow>
        </div>
        {isLoading ? (
          <SidebarSkeleton />
        ) : (
          <>
            {ungrouped.length > 0 || rootFolders.length > 0 ? (
              <SectionHeader label="Projects" />
            ) : null}
            {ungrouped.length > 0 ? (
              <>
                <div className="flex flex-col">
                  {ungrouped.map((project) => (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      summary={summaryByProject.get(project.id)}
                      active={activeProjectId === project.id}
                      onClick={() => openProject(project.id)}
                    />
                  ))}
                </div>
              </>
            ) : null}
            {rootFolders.map((folder) => renderFolder(folder, false))}
            {(projects ?? []).length > 0 ? (
              <div className="mt-2">
                <SidebarRow onClick={onNewProject}>
                  <Icon name="Plus" className="size-3.5 shrink-0" />
                  <span className="flex-1">New project</span>
                </SidebarRow>
              </div>
            ) : null}
            {presets ? (
              <>
                <SectionHeader label="Agent presets" />
                <div className="flex flex-col">
                  {presets.map((preset) => (
                    <SidebarRow
                      key={preset.id}
                      onClick={() => setPresetDialog({ key: Date.now(), editing: preset })}
                    >
                      <Icon name="Bot" className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                      {preset.environmentKind === "new-worktree" ? (
                        <Hint label="Spawns a new worktree" side="left">
                          <span
                            aria-label="Spawns a new worktree"
                            className="flex shrink-0 text-muted-foreground/70"
                          >
                            <Icon name="GitBranch" className="size-3" />
                          </span>
                        </Hint>
                      ) : null}
                    </SidebarRow>
                  ))}
                  {presets.length === 0 ? (
                    <EmptyState className="mx-2 my-1" message="No presets yet." />
                  ) : null}
                  <SidebarRow onClick={() => setPresetDialog({ key: Date.now(), editing: null })}>
                    <Icon name="Plus" className="size-3.5 shrink-0" />
                    <span className="flex-1">New preset</span>
                  </SidebarRow>
                </div>
              </>
            ) : null}
          </>
        )}
      </nav>
      <Separator />
      <div className="shrink-0 px-2 py-2">
        <SidebarRow active={route.kind === "manage"} onClick={() => onNavigate({ kind: "manage" })}>
          <Icon name="Settings" className="size-3.5 shrink-0" />
          <span className="flex-1">Manage</span>
        </SidebarRow>
      </div>
      {presetDialog ? (
        <PresetDialog
          key={presetDialog.key}
          open
          onOpenChange={(open) => {
            if (!open) setPresetDialog(null);
          }}
          editing={presetDialog.editing}
          onSave={(draft) => savePresetDraft(rpc, presetDialog.editing, draft)}
        />
      ) : null}
    </div>
  );
}
