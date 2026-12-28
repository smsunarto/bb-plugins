import { ThreadChat, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import type { ReactNode } from "react";
import { useAdvisor } from "./use-advisor.ts";

/** The advisor's own thread beside the thread it advises. Messages here reach the advisor. */
export function AdvisorTab({ threadId }: ExperimentalThreadTabProps) {
  const { advisor, error } = useAdvisor(threadId);
  let content: ReactNode = null;
  if (advisor)
    content = (
      <ThreadChat key={advisor.threadId} threadId={advisor.threadId} className="min-h-0 flex-1" />
    );
  else if (advisor === null)
    content = <EmptyState message="This thread’s agent has not consulted its advisor." />;
  else if (error) content = <EmptyState message={`Advisor not loaded: ${error.message}`} />;
  return (
    <div
      data-bb-plugin="scott-advisor"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground"
    >
      {content}
    </div>
  );
}
