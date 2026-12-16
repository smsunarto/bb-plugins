import { QueryClientProvider } from "@tanstack/react-query";
import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent } from "@bb-plugins/ui/card";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { Item, ItemActions, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { BlockReasonText, BLOCK_SUMMARY_CLASS } from "../../app/blocked-alert.tsx";
import { useClearedRefusal, useRefusalFocus } from "../../app/refusal-notice.ts";
import {
  blockTitle,
  failureText,
  isReadOnlyRefusal,
  NOT_SAVED_READ_ONLY,
} from "../../shared/block.ts";
import { Hint, UnsavedDot } from "../../app/hint.tsx";
import { claimEscape } from "../../app/keys.ts";
import { queryClient } from "../../app/query.ts";
import { RulesSection } from "../../app/rules.tsx";
import { useRpcQuery } from "../../app/rpc.ts";
import type { CatalogChange, CatalogListing } from "../contract.ts";
import "../../prompts/app/prompt-editor.css";
import { errorsOf, useCatalogChange, useFocusOnMount, usePublish } from "./shared.tsx";
import {
  draftKey,
  draftPaths,
  parseCatalogRoute,
  publishState,
  publishTrouble,
  sameSelection,
  useDraftKeys,
  useExistingDraftKeys,
  useGo,
  type CatalogSelection,
  type Deleted,
  type Skill,
} from "./state.ts";

/** The Global tab's sidebar: publish status, docs, rules, skills, and recently deleted entries. */

function Shimmer({ rows }: { rows: number }) {
  return (
    <div className="pe-list" aria-busy="true" aria-label="Loading the catalog">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton
          key={index}
          className="m-2 h-3"
          style={{ width: `${60 + ((index * 23) % 35)}%` }}
        />
      ))}
    </div>
  );
}

function StatusLine({
  listing,
  refreshError,
  compactHome,
}: {
  listing: CatalogListing;
  refreshError: string | null;
  compactHome?: boolean;
}) {
  const publish = usePublish();
  const state = publishState(listing.published, listing.blocked);
  const blockedId = useId();
  const shadows = useRpcQuery("catalogShadows", null, { staleTime: 5 * 60_000 });
  const skills = listing.skills.length;
  return (
    <div className="pe-status">
      <div className="pe-catalog-status">
        <span className="pe-meta shrink-0 tabular-nums">
          {skills.toLocaleString()} skill{skills === 1 ? "" : "s"} ·{" "}
          {listing.docs.length.toLocaleString()} doc
          {listing.docs.length === 1 ? "" : "s"}
        </span>
        <span className="pe-meta min-w-0 truncate" title={state.text} data-tone={state.tone}>
          {state.text}
        </span>
        {state.tone !== undefined && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
            disabled={publish.isPending || listing.blocked !== undefined}
            aria-describedby={listing.blocked === undefined ? undefined : blockedId}
            onClick={() => publish.mutate(null)}
          >
            {publish.isPending ? "Publishing…" : "Publish"}
          </Button>
        )}
      </div>
      {listing.blocked !== undefined && (
        <details className="min-w-0">
          <summary className={`pe-meta ${BLOCK_SUMMARY_CLASS}`} data-tone="bad">
            {blockTitle(listing.readOnly === true)}
          </summary>
          <p id={blockedId} className="pe-meta pe-wrap mt-1 min-w-0">
            <BlockReasonText text={listing.blocked} />
          </p>
        </details>
      )}
      {compactHome && (
        <details className="min-w-0">
          <summary className={`pe-meta ${BLOCK_SUMMARY_CLASS}`}>Source folder</summary>
          <p className="pe-meta pe-wrap mt-1 min-w-0">
            <code className="pe-mono">{listing.sourcePath}</code>
          </p>
        </details>
      )}
      {listing.conflicts.length > 0 && (
        <details className="min-w-0">
          <summary className={`pe-meta pe-wrap ${BLOCK_SUMMARY_CLASS}`} data-tone="warn">
            {listing.conflicts.length} sync conflict{listing.conflicts.length === 1 ? "" : "s"} in{" "}
            conflicts/
          </summary>
          <ul className="mt-1 flex min-w-0 flex-col gap-1 ps-3">
            {listing.conflicts.map((conflictPath) => (
              <li key={conflictPath} className="pe-meta pe-mono pe-wrap min-w-0" data-tone="warn">
                {conflictPath}
              </li>
            ))}
          </ul>
        </details>
      )}
      {refreshError !== null && (
        <output className="pe-meta pe-wrap" data-tone="warn">
          Showing the last list; refresh failed: {refreshError}
        </output>
      )}
      {shadows.data?.checked === false && (
        <p className="pe-meta pe-wrap" data-tone="warn">
          Could not check names against bb's skills: {shadows.data.error}
        </p>
      )}
    </div>
  );
}

function matches(filter: string, ...texts: string[]) {
  return filter === "" || texts.some((text) => text.toLowerCase().includes(filter));
}

/**
 * One skill's disclosure. Memoized with primitive props, so typing in the editor
 * or refetching an unchanged listing does not re-render every skill.
 */
const CatalogSkillGroup = memo(function CatalogSkillGroup(props: {
  skill: Skill;
  owner: string | undefined;
  trouble: boolean;
  /** The selected file's path when it belongs to this skill. */
  selectedPath: string | null;
  /** Paths with drafts, NUL-joined (see `draftPaths`). */
  pending: string;
  /** Paths whose draft started from an existing disk file (`baseSha !== null`), NUL-joined. */
  existingPending: string;
  reveal: boolean;
  onSelect: (selection: CatalogSelection) => void;
}) {
  const { skill, owner, trouble, selectedPath, reveal, onSelect } = props;
  const disclosure = useRef<HTMLDetailsElement>(null);
  const selectedHere = selectedPath !== null;
  useLayoutEffect(() => {
    // Reveal a newly selected file or a filter hit without undoing a manual collapse on refetch.
    if ((selectedHere || reveal) && disclosure.current) disclosure.current.open = true;
  }, [selectedHere, reveal]);
  // Mount file controls on first expansion. A routed file or a path match
  // needs its rows in the same commit that reveals the disclosure.
  const [showFiles, setShowFiles] = useState(selectedHere || reveal);
  if (!showFiles && (selectedHere || reveal)) setShowFiles(true);
  const pending = props.pending === "" ? [] : props.pending.split("\u0000");
  const existingPending = new Set(
    props.existingPending === "" ? [] : props.existingPending.split("\u0000"),
  );
  const known = new Set(showFiles ? skill.files.map((file) => file.path) : []);
  const extra = pending.filter((path) => !known.has(path));
  if (selectedPath !== null && !known.has(selectedPath) && !extra.includes(selectedPath))
    extra.push(selectedPath);
  const row = (path: string, isNew: boolean) => (
    <Item key={path} asChild size="row" className="relative">
      <button
        type="button"
        aria-current={path === selectedPath || undefined}
        onClick={() => onSelect({ skill: skill.name, path })}
      >
        <ItemContent>
          <ItemTitle>{path}</ItemTitle>
        </ItemContent>
        {(isNew || pending.includes(path)) && (
          <ItemActions className="gap-1">
            {isNew && (
              <Badge variant="secondary" className="py-0">
                new
              </Badge>
            )}
            {pending.includes(path) && <UnsavedDot />}
          </ItemActions>
        )}
      </button>
    </Item>
  );
  return (
    <details
      ref={disclosure}
      className="pe-skill"
      data-skill={skill.name}
      onToggle={(event) => {
        if (!showFiles && event.currentTarget.open) setShowFiles(true);
      }}
    >
      <Hint
        label={
          owner === undefined
            ? skill.description
            : `${skill.description} Shadows: bb also delivers ${skill.name} from ${owner}.`.trim()
        }
      >
        <summary className="pe-skill-summary">
          <span className="pe-summary-line">
            <span className="pe-row-label" title={skill.name}>
              {skill.name}
            </span>
            {!skill.enabled && (
              <Badge variant="outline" className="py-0">
                off
              </Badge>
            )}
            {trouble && (
              <Badge variant="danger" className="py-0">
                clash
              </Badge>
            )}
            {owner !== undefined && (
              <Badge variant="warning" className="py-0">
                shadows
                <span className="sr-only">
                  : bb also delivers {skill.name} from {owner}
                </span>
              </Badge>
            )}
            {pending.length > 0 && <UnsavedDot />}
          </span>
        </summary>
      </Hint>
      {showFiles && (
        <div className="ps-3">
          {skill.files.map((file) => row(file.path, false))}
          {extra.map((path) => row(path, !existingPending.has(path)))}
        </div>
      )}
    </details>
  );
});

type FormField = { name: string; label: string; placeholder: string; maxLength: number };

/** A sidebar "+ New …" row that opens a small form in place. */
function InlineForm(props: {
  label: string;
  fields: FormField[];
  submit: string;
  /** The catalog is read-only, so the row cannot open its form. */
  readOnly: boolean;
  /** When the listing `readOnly` came from arrived. */
  receivedAt: () => number;
  onSubmit: (values: Record<string, string>) => Promise<string[] | null>;
}) {
  const [open, setOpen] = useState(false);
  // An open form stays open when the store turns read-only, so a refusal stays readable.
  if (!open) {
    return (
      <Item asChild size="row">
        <button type="button" disabled={props.readOnly} onClick={() => setOpen(true)}>
          <ItemTitle>+ {props.label}</ItemTitle>
        </button>
      </Item>
    );
  }
  return <InlineFormFields {...props} onClose={() => setOpen(false)} />;
}

function InlineFormFields(props: {
  label: string;
  fields: FormField[];
  submit: string;
  readOnly: boolean;
  receivedAt: () => number;
  onSubmit: (values: Record<string, string>) => Promise<string[] | null>;
  onClose: () => void;
}) {
  const { readOnly, receivedAt } = props;
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const first = useFocusOnMount<HTMLInputElement>();
  // A read-only refusal, shown as DeletedRow's and the editor's are: until a listing fetched
  // after it reports no read-only block.
  const [refusal, setRefusal] = useState<{ error: unknown; submittedAt: number } | null>(null);
  const reset = useCallback(() => setRefusal(null), []);
  const refused = useClearedRefusal(
    { error: refusal?.error, submittedAt: refusal?.submittedAt ?? 0, reset },
    { readOnly, receivedAt },
  );
  const returnTo = useCallback(() => first.current, [first]);
  const notice = useRefusalFocus<HTMLDivElement>(refused, {
    scroll: "nearest",
    returnTo,
    readOnly,
  });
  return (
    <Card size="xs" className="my-1">
      <CardContent>
        <form
          className="flex flex-col gap-2"
          aria-label={props.label}
          onSubmit={async (event) => {
            event.preventDefault();
            const submittedAt = Date.now();
            setBusy(true);
            setRefusal(null);
            setErrors([]);
            try {
              const failed = await props.onSubmit(values);
              if (failed === null) props.onClose();
              else setErrors(failed);
            } catch (error) {
              if (isReadOnlyRefusal(error)) setRefusal({ error, submittedAt });
              else setErrors([failureText(error)]);
            } finally {
              setBusy(false);
            }
          }}
        >
          {props.fields.map((field, index) => (
            <Input
              key={field.name}
              ref={index === 0 ? first : undefined}
              className="h-8"
              disabled={readOnly}
              aria-label={field.label}
              placeholder={field.placeholder}
              maxLength={field.maxLength}
              value={values[field.name] ?? ""}
              onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
              onKeyDown={(event) => claimEscape(event, props.onClose)}
            />
          ))}
          {refused && (
            <Alert variant="destructive" role="alert" {...notice}>
              <AlertDescription>{NOT_SAVED_READ_ONLY}</AlertDescription>
            </Alert>
          )}
          {errors.map((error) => (
            <FieldError key={error} className="break-words">
              {error}
            </FieldError>
          ))}
          <div className="pe-actions justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={props.onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || readOnly}>
              {busy ? "Creating…" : props.submit}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function DeletedRow({
  entry,
  readOnly,
  receivedAt,
}: {
  entry: Deleted;
  readOnly: boolean;
  /** When the listing `readOnly` came from arrived. */
  receivedAt: () => number;
}) {
  const change = useCatalogChange();
  const [confirm, setConfirm] = useState(false);
  const failed = change.data && change.data.outcome !== "saved" ? errorsOf(change.data) : [];
  const refused = useClearedRefusal(change, { readOnly, receivedAt });
  // Focus goes back to the refused action, whichever of the row's buttons is shown.
  const restore = useRef<HTMLButtonElement>(null);
  const forget = useRef<HTMLButtonElement>(null);
  const returnTo = useCallback(() => restore.current ?? forget.current, []);
  const refusal = useRefusalFocus<HTMLDivElement>(refused, {
    scroll: "nearest",
    returnTo,
    readOnly,
  });
  const errors = [
    ...failed,
    ...(change.error && !isReadOnlyRefusal(change.error) ? [failureText(change.error)] : []),
  ];
  const ref = { kind: entry.kind, key: entry.key };
  return (
    <div>
      <Item size="row">
        <ItemContent>
          <ItemTitle>{entry.name}</ItemTitle>
        </ItemContent>
        <ItemActions className="gap-2">
          <Badge variant="outline" className="py-0">
            {entry.kind}
          </Badge>
          {confirm ? (
            <>
              <Button
                ref={forget}
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs text-destructive"
                disabled={change.isPending || readOnly}
                onClick={() => change.mutate({ op: "forget", ...ref })}
              >
                Remove for good
              </Button>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => setConfirm(false)}
              >
                Keep
              </Button>
            </>
          ) : (
            <>
              <Button
                ref={restore}
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                disabled={change.isPending || readOnly}
                onClick={() => change.mutate({ op: "restore", ...ref })}
              >
                Restore
              </Button>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                disabled={readOnly}
                onClick={() => setConfirm(true)}
              >
                Remove
              </Button>
            </>
          )}
        </ItemActions>
      </Item>
      {confirm && (
        <p className="pe-meta pe-wrap px-2 pb-1">This removes the saved copy permanently.</p>
      )}
      {refused && (
        <div className="px-2 pb-1">
          <Alert variant="destructive" role="alert" {...refusal}>
            <AlertDescription>{NOT_SAVED_READ_ONLY}</AlertDescription>
          </Alert>
        </div>
      )}
      {errors.length > 0 && (
        <div className="px-2 pb-1">
          <Alert variant="destructive" role="alert">
            <AlertDescription className="min-w-0 break-words">
              {errors.map((error) => (
                <p key={error}>{error}</p>
              ))}
            </AlertDescription>
          </Alert>
        </div>
      )}
    </div>
  );
}

function CatalogNav(props: {
  listing: CatalogListing;
  /** When `listing` arrived. */
  receivedAt: () => number;
  subPath: string;
  filterText: string;
}) {
  const { listing, receivedAt, subPath, filterText } = props;
  const dirty = useDraftKeys();
  const existingDirty = useExistingDraftKeys();
  const go = useGo();
  const change = useCatalogChange();
  const shadows = useRpcQuery("catalogShadows", null, { staleTime: 5 * 60_000 });
  const filter = filterText.trim().toLowerCase();
  const selection = parseCatalogRoute(subPath);
  const owners = new Map(
    shadows.data?.checked ? shadows.data.shadows.map((s) => [s.name, s.owner] as const) : [],
  );
  const docs = listing.docs.filter((doc) => matches(filter, doc.name));
  const skills = listing.skills.flatMap((skill) => {
    if (matches(filter, skill.name, skill.description)) return [{ skill, reveal: false }];
    return skill.files.some((file) => matches(filter, file.path)) ? [{ skill, reveal: true }] : [];
  });
  const agentsTrouble =
    listing.published?.ok === true &&
    (listing.published.report.conflicts.includes("AGENTS.md") ||
      listing.published.report.failed.some((f) => f.name === "AGENTS.md"));

  const create = async (op: CatalogChange) => {
    const result = await change.mutateAsync(op);
    if (result.outcome !== "saved") return errorsOf(result);
    return result;
  };

  return (
    <nav className="pe-list" aria-label="Catalog">
      <section className="pe-section" aria-label="Global instructions">
        <h3 className="pe-label">
          Global instructions
          {agentsTrouble && (
            <Badge variant="danger" className="ml-1 py-0 normal-case tracking-normal">
              clash
            </Badge>
          )}
        </h3>
        {docs.map((doc) => {
          const entry = { doc: doc.id };
          return (
            <Item key={doc.id} asChild size="row" className="relative">
              <button
                type="button"
                aria-current={sameSelection(selection, entry) || undefined}
                onClick={() => go(entry)}
              >
                <ItemContent>
                  <ItemTitle title={doc.name}>{doc.name}</ItemTitle>
                </ItemContent>
                {(!doc.enabled || dirty.has(draftKey(entry))) && (
                  <ItemActions className="gap-1">
                    {!doc.enabled && (
                      <Badge variant="outline" className="py-0">
                        off
                      </Badge>
                    )}
                    {dirty.has(draftKey(entry)) && <UnsavedDot />}
                  </ItemActions>
                )}
              </button>
            </Item>
          );
        })}
        {listing.docs.length === 0 && (
          <EmptyState className="mx-2 my-1" message="No global instructions yet." />
        )}
        <InlineForm
          label="New doc"
          submit="Create"
          readOnly={listing.readOnly === true}
          receivedAt={receivedAt}
          fields={[{ name: "name", label: "Doc name", placeholder: "Doc name", maxLength: 80 }]}
          onSubmit={async ({ name = "" }) => {
            const result = await create({ op: "createDoc", name });
            if (Array.isArray(result)) return result;
            if (result.id) go({ doc: result.id });
            return null;
          }}
        />
      </section>
      <RulesSection subPath={subPath} />
      <section className="pe-section" aria-label="Skills">
        <h3 className="pe-label">Skills</h3>
        {skills.map(({ skill, reveal }) => (
          <CatalogSkillGroup
            key={skill.name}
            skill={skill}
            owner={owners.get(skill.name)}
            trouble={publishTrouble(listing.published, skill.name) !== null}
            selectedPath={
              selection !== null && "skill" in selection && selection.skill === skill.name
                ? selection.path
                : null
            }
            pending={draftPaths(dirty, skill.name)}
            existingPending={draftPaths(existingDirty, skill.name)}
            reveal={reveal && filter !== ""}
            onSelect={go}
          />
        ))}
        {filter !== "" && skills.length === 0 && docs.length === 0 && (
          <EmptyState className="mx-2 my-1" message={`Nothing matches “${filterText.trim()}”.`} />
        )}
        <InlineForm
          label="New skill"
          submit="Create"
          readOnly={listing.readOnly === true}
          receivedAt={receivedAt}
          fields={[
            { name: "name", label: "Skill name", placeholder: "skill-name", maxLength: 64 },
            {
              name: "description",
              label: "Skill description",
              placeholder: "When agents should use it",
              maxLength: 1024,
            },
          ]}
          onSubmit={async ({ name = "", description = "" }) => {
            const result = await create({ op: "createSkill", name, description });
            if (Array.isArray(result)) return result;
            go({ skill: name.trim(), path: "SKILL.md" });
            return null;
          }}
        />
      </section>
      {listing.deleted.length > 0 && (
        <section className="pe-section" aria-label="Recently deleted">
          <h3 className="pe-label">Recently deleted</h3>
          {listing.deleted.map((entry) => (
            <DeletedRow
              key={`${entry.kind}:${entry.key}`}
              entry={entry}
              readOnly={listing.readOnly === true}
              receivedAt={receivedAt}
            />
          ))}
        </section>
      )}
    </nav>
  );
}

function CatalogTabBody({ subPath, compactHome }: { subPath: string; compactHome?: boolean }) {
  const listing = useRpcQuery("catalog", null);
  const [filterText, setFilterText] = useState("");
  if (!listing.data && listing.isError) {
    return (
      <div className="pe-panel pe-sidebar">
        <div className="pe-tab-state">
          <Alert variant="destructive" role="alert">
            <AlertDescription>{listing.error.message}</AlertDescription>
          </Alert>
        </div>
      </div>
    );
  }
  return (
    <div className="pe-panel pe-sidebar">
      {/* Stays below the editor switcher while the long skill list scrolls. */}
      <div className="pe-catalog-head">
        {listing.data ? (
          <StatusLine
            listing={listing.data}
            refreshError={listing.isError ? listing.error.message : null}
            compactHome={compactHome}
          />
        ) : (
          <div className="pe-status" aria-hidden="true">
            <div className="pe-catalog-status">
              <Skeleton className="h-3 w-2/3" />
            </div>
            {compactHome && (
              <div className="pe-catalog-status">
                <Skeleton className="h-3 w-24" />
              </div>
            )}
          </div>
        )}
        <div className="pe-filter">
          <Input
            className="h-8"
            type="search"
            aria-label="Filter the catalog"
            placeholder="Filter docs, skills, and files"
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            onKeyDown={(event) => {
              if (filterText) claimEscape(event, () => setFilterText(""));
            }}
          />
        </div>
      </div>
      {listing.data ? (
        <CatalogNav
          listing={listing.data}
          receivedAt={() => listing.dataUpdatedAt}
          subPath={subPath}
          filterText={filterText}
        />
      ) : (
        <Shimmer rows={8} />
      )}
    </div>
  );
}

export function CatalogTab({ subPath, compactHome }: { subPath: string; compactHome?: boolean }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <CatalogTabBody subPath={subPath} compactHome={compactHome} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
