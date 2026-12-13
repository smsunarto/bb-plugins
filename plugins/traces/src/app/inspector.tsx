import { memo, createElement, useState } from "react";
import type { RefObject } from "react";
import type { TraceEvent } from "../shared/model.ts";
import { useRpcQuery } from "./rpc.ts";
import { BackButton, Empty, Evidence, QueryError } from "./controls.tsx";
import { defaultTraceRenderers } from "./renderers.tsx";
import type { TraceRendererRegistry } from "./renderers.tsx";
import { JsonView } from "./json-view.tsx";
import { decodeRawPage } from "./raw-text.ts";
import { experimental_ShortcutHint as ShortcutHint } from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { Item, ItemActions, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";

function RawRecord({ hostId, eventId }: { hostId: string; eventId: string }) {
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1) ?? 0;
  const result = useRpcQuery(
    "raw",
    { hostId, eventId, offset: Math.max(0, offset - 3), limit: 65_542 },
    { gcTime: 0, staleTime: 0, retry: false },
  );
  if (result.isPending) return <Empty heading="Reading source record…" />;
  if (result.error) return <QueryError error={result.error} retry={() => void result.refetch()} />;
  if (!result.data) return null;
  const data = result.data;
  if (data.state !== "available")
    return (
      <output className="mb-2 block">
        <Alert variant="warning" role="none">
          <AlertDescription>
            {data.message ?? `Source ${data.state}. Refresh the index to continue.`}
          </AlertDescription>
        </Alert>
      </output>
    );
  const text = decodeRawPage(data.base64, data.offset, data.nextOffset === null);
  let value: unknown;
  if (offset === 0 && data.nextOffset === null) {
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
  }
  return (
    <div className="tr-raw">
      <p className="tr-raw-range">
        Original JSONL · {data.totalBytes.toLocaleString()} bytes
        {data.nextOffset !== null || offset > 0
          ? ` · overlapping chunk from byte ${data.offset.toLocaleString()}`
          : ""}
      </p>
      {/* A chunked or unparseable record has no tree to walk, so it keeps the text. */}
      {value === undefined ? <pre className="tr-code">{text}</pre> : <JsonView value={value} />}
      {(offset > 0 || data.nextOffset !== null) && (
        <div className="tr-pages">
          <Button
            variant="outline"
            size="sm"
            disabled={offset === 0}
            onClick={() => setOffsets(offsets.slice(0, -1))}
          >
            Previous chunk
          </Button>
          <span>64 KiB chunks</span>
          <Button
            variant="outline"
            size="sm"
            disabled={data.nextOffset === null}
            onClick={() => {
              if (data.nextOffset !== null) setOffsets([...offsets, offset + 65_536]);
            }}
          >
            Next chunk
          </Button>
        </div>
      )}
    </div>
  );
}

function ViewSwitcher({
  available,
  raw,
  onRaw,
}: {
  available: boolean;
  raw: boolean;
  onRaw: (value: boolean) => void;
}) {
  if (!available) return null;
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label="Record view"
      value={raw ? "raw" : "formatted"}
      onValueChange={(value) => {
        if (value) onRaw(value === "raw");
      }}
    >
      <ToggleGroupItem value="formatted" className="h-6 text-xs max-md:h-11 pointer-coarse:h-11">
        Formatted
      </ToggleGroupItem>
      <ToggleGroupItem value="raw" className="h-6 text-xs max-md:h-11 pointer-coarse:h-11">
        Raw
        <ShortcutHint className="tr-shortcut" shortcut={{ label: "r", ariaKeyshortcuts: "R" }} />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

// A call's own status stays "requested"; its folded result holds the outcome.
function eventStatus(event: TraceEvent, related: readonly TraceEvent[] = []) {
  if (!event.tool) return null;
  const outcome =
    event.kind === "tool_call"
      ? related.find((item) => item.kind === "tool_result")?.tool?.status
      : undefined;
  return outcome ?? event.tool.status;
}

function InspectorTitle({
  event,
  related,
}: {
  event: TraceEvent;
  related?: readonly TraceEvent[];
}) {
  const status = eventStatus(event, related);
  const tone = status === "error" || event.kind === "diagnostic" ? "danger" : undefined;
  return (
    <div className="tr-inspector-title">
      <span className="tr-eyebrow" data-tone={tone}>
        {event.role ?? event.kind.replaceAll("_", " ")}
      </span>
      <div className="tr-inspector-headline">
        <h2>{event.title}</h2>
        {event.tool && (
          <Badge variant="outline" className="max-w-full">
            <code className="truncate">{event.tool.name}</code>
          </Badge>
        )}
      </div>
      <div className="tr-inspector-meta" data-tone={tone}>
        {status ?? event.template}
      </div>
    </div>
  );
}

export const Inspector = memo(function Inspector({
  hostId,
  selected,
  raw,
  onRaw,
  onSelect,
  inspectorRef,
  onBack,
  renderers = defaultTraceRenderers,
}: {
  hostId: string;
  selected: TraceEvent;
  raw: boolean;
  onRaw: (value: boolean) => void;
  onSelect: (event: TraceEvent) => void;
  inspectorRef: RefObject<HTMLElement | null>;
  onBack?: () => void;
  renderers?: TraceRendererRegistry;
}) {
  const result = useRpcQuery(
    "event",
    { hostId, eventId: selected.id },
    { gcTime: 0, staleTime: 1000, retry: false },
  );
  const data = result.data;
  const event = data?.event ?? selected;
  const hasFormattedView = renderers.hasFormattedView(event, data?.body);
  const showRaw = raw || Boolean(data?.body && !hasFormattedView);
  return (
    <section className="tr-inspector" ref={inspectorRef} tabIndex={-1} aria-label="Event inspector">
      <div className="tr-column-heading">
        {onBack && <BackButton label="Back to timeline" onBack={onBack} />}
        <span className="tr-column-label">Inspector</span>
        <ViewSwitcher available={hasFormattedView} raw={raw} onRaw={onRaw} />
      </div>
      <div className="tr-inspector-scroll">
        <InspectorTitle event={event} related={data?.related} />
        <Evidence evidence={event.evidence} />
        {showRaw ? (
          <RawRecord key={event.id} hostId={hostId} eventId={event.id} />
        ) : result.isPending ? (
          <Empty heading="Loading event…" />
        ) : result.error ? (
          <QueryError error={result.error} retry={() => void result.refetch()} />
        ) : data ? (
          <>
            {data.sourceState !== "available" && (
              <output className="mb-2 block">
                <Alert variant="warning" role="none">
                  <AlertDescription>
                    {data.message ?? `Source ${data.sourceState}. Refresh the index to continue.`}
                  </AlertDescription>
                </Alert>
              </output>
            )}
            {data.bodyTruncated && (
              <Alert variant="warning" role="none" className="mb-2">
                <AlertDescription>
                  Preview shortened. Open raw to inspect the complete source record.
                </AlertDescription>
              </Alert>
            )}
            {data.body &&
              createElement(renderers.resolve(event.template), {
                event,
                body: data.body,
                related: data.related,
                onRaw: onRaw.bind(null, true),
              })}
            {data.related.length > 0 && (
              <div className="tr-detail-section">
                <h3>Related events</h3>
                {data.related.map((related) => (
                  <Item asChild variant="outline" size="row" className="mb-1" key={related.id}>
                    {/* The label is the title inside ItemTitle, deeper than the rule looks. */}
                    {/* oxlint-disable-next-line jsx-a11y/control-has-associated-label */}
                    <button type="button" onClick={() => onSelect(related)}>
                      <ItemContent>
                        <ItemTitle>
                          {related.kind === "tool_result" ? "↙" : "↗"} {related.title}
                        </ItemTitle>
                      </ItemContent>
                      <ItemActions>
                        <small className="text-muted-foreground">L{related.provenance.line}</small>
                      </ItemActions>
                    </button>
                  </Item>
                ))}
              </div>
            )}
          </>
        ) : null}
        <Collapsible className="tr-provenance">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="group max-w-full min-w-0 max-md:h-11 pointer-coarse:h-11"
            >
              <Icon name="ChevronRight" aria-hidden className="group-data-[state=open]:rotate-90" />
              Source · line {event.provenance.line}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent asChild>
            <dl>
              <dt>Path</dt>
              <dd>{event.provenance.path}</dd>
              <dt>Record pointer</dt>
              <dd>{event.provenance.pointer || "/"}</dd>
              <dt>Event ID</dt>
              <dd>{event.id}</dd>
              <dt>Bytes</dt>
              <dd>
                {event.provenance.byteOffset} + {event.provenance.byteLength}
              </dd>
              <dt>Record SHA-256</dt>
              <dd>{event.provenance.recordHash}</dd>
            </dl>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </section>
  );
});
