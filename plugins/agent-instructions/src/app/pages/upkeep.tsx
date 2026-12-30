import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { cn } from "../../../lib/utils.ts";
import type { CatalogListing } from "../../catalog/contract.ts";
import { useIssues, type Issue } from "../attention.ts";
import { messageOf, refusalOf, useCatalog, useCatalogChange, useMcp } from "../data.ts";
import { ICON } from "../icons.tsx";
import {
  Act,
  Banner,
  Column,
  Failed,
  Nothing,
  RowSkeletons,
  SCROLL,
  TOUCH,
  useGo,
} from "../page.tsx";
import { queryKey, useRpcMutation } from "../rpc.ts";
import { SignInButton } from "./mcp.tsx";

/** What only a person can settle, one line each. */
export function AttentionPage() {
  const { issues, loading, failed } = useIssues(useMcp());
  if (issues.length === 0 && failed === null && !loading)
    return <Nothing>Nothing needs you.</Nothing>;
  return (
    <Column className="gap-2">
      {failed !== null && <Failed error={failed.error} retry={failed.retry} />}
      {issues.length === 0 && loading && (
        <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading">
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-12 rounded-lg" />
        </div>
      )}
      {issues.map((issue) => (
        <Banner
          key={issue.key}
          tone={issue.tone}
          actions={
            <>
              {issue.detail !== undefined && <Details text={issue.detail} />}
              <IssueAct issue={issue} />
            </>
          }
        >
          <p className="min-w-0 break-words">{issue.text}</p>
        </Banner>
      ))}
    </Column>
  );
}

const Details = ({ text }: { text: string }) => (
  <Popover>
    <PopoverTrigger asChild>
      <Act icon="FileText" variant="ghost">
        Details
      </Act>
    </PopoverTrigger>
    <PopoverContent align="end" className="max-w-96 p-3 break-words">
      {text}
    </PopoverContent>
  </Popover>
);

function IssueAct({ issue }: { issue: Issue }) {
  const client = useQueryClient();
  const go = useGo();
  const [copied, setCopied] = useState(false);
  const publish = useRpcMutation("publishCatalog", {
    onSettled: () => client.invalidateQueries({ queryKey: queryKey("catalog") }),
  });
  const { act } = issue;
  if (act === undefined) return null;
  if (act.kind === "sign-in") return <SignInButton connection={act.connection} />;
  if (act.kind === "publish")
    return (
      <Act icon="Repeat" disabled={publish.isPending} onClick={() => publish.mutate(null)}>
        {publish.isPending ? "Publishing…" : "Publish again"}
      </Act>
    );
  if (act.kind === "copy")
    return (
      <Act
        icon={copied ? "Check" : "Copy"}
        onClick={() =>
          void navigator.clipboard.writeText(act.text).then(() => {
            setCopied(true);
            return undefined;
          })
        }
      >
        {copied ? "Copied" : "Copy path"}
      </Act>
    );
  return (
    <Act icon="ExternalLink" onClick={() => go(act.route)}>
      Open
    </Act>
  );
}

type Deleted = CatalogListing["deleted"][number];

/** Skills, global files and rules that can still come back. */
export function DeletedPage() {
  const catalog = useCatalog();
  const change = useCatalogChange();
  const [error, setError] = useState<string | null>(null);
  const run = async (op: "restore" | "forget", { kind, key }: Deleted) => {
    setError(null);
    try {
      setError(refusalOf(await change.mutateAsync({ op, kind, key })));
    } catch (thrown) {
      setError(messageOf(thrown));
    }
  };
  if (catalog.data === undefined)
    return catalog.isError ? (
      <Column>
        <Failed error={catalog.error.message} retry={() => void catalog.refetch()} />
      </Column>
    ) : (
      <RowSkeletons rows={4} className="h-11 max-md:h-15 max-md:px-4" />
    );
  const { deleted, readOnly = false } = catalog.data;
  const recent = deleted.toSorted((a, b) => b.at - a.at);
  return (
    <div className={cn("min-h-0 flex-1 pb-16", SCROLL)}>
      {error !== null && (
        <div className="px-5 py-3 max-md:px-4">
          <Failed error={error} />
        </div>
      )}
      <ul>
        {recent.map((item) => (
          <li
            key={`${item.kind}:${item.key}`}
            className="flex min-h-11 min-w-0 items-center gap-3 border-b border-border px-5 max-md:min-h-15 max-md:px-4"
          >
            <Icon
              name={ICON[item.kind]}
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <div className="flex min-w-0 flex-1 gap-x-3 max-md:flex-col">
              <span className="max-w-full shrink-0 truncate font-medium" title={item.name}>
                {item.name}
              </span>
              {item.reason !== undefined && (
                <span className="min-w-0 truncate text-muted-foreground" title={item.reason}>
                  {item.reason}
                </span>
              )}
            </div>
            <Act
              icon="ai/revert"
              aria-label={`Restore ${item.name}`}
              disabled={readOnly || change.isPending}
              onClick={() => void run("restore", item)}
            >
              Restore
            </Act>
            <Forget
              name={item.name}
              disabled={readOnly || change.isPending}
              onForget={() => void run("forget", item)}
            />
          </li>
        ))}
      </ul>
      {deleted.length === 0 && <Nothing>Nothing was deleted.</Nothing>}
    </div>
  );
}

function Forget({
  name,
  disabled,
  onForget,
}: {
  name: string;
  disabled: boolean;
  onForget: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          tone="danger"
          aria-label={`Delete ${name} for good`}
          disabled={disabled}
          className={TOUCH}
        >
          <Icon name="Trash2" className="size-3.5" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto max-w-md p-0">
        {/* A name too long for one line takes its own lines, above the answers. */}
        <div className="flex flex-wrap items-center justify-end gap-2 p-2 pl-3.5 max-md:px-4 max-md:pb-4">
          <span className="min-w-0 flex-auto wrap-anywhere">Delete {name} for good?</span>
          <span className="flex shrink-0 gap-2">
            <Act icon="X" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Act>
            <Act
              icon="Trash2"
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onForget();
              }}
            >
              Delete
            </Act>
          </span>
        </div>
      </PopoverContent>
    </Popover>
  );
}
