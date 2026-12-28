import { memo, useEffect, useId, useRef, useState } from "react";
import { experimental_Diff as Diff, Markdown, UrlLink } from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@bb-plugins/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@bb-plugins/ui/field";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import {
  MAX_NOTE,
  type Feedback,
  type FindingFeedback,
  type ReviewComment,
} from "../lib/feedback-contract";
import { REVIEW_CATEGORIES } from "../lib/types";

export const findingOptions = [
  { value: "valid", label: "Valid", icon: "Check" },
  { value: "false_positive", label: "False positive", short: "False alarm", icon: "X" },
  {
    value: "wrong_priority",
    label: "Wrong priority",
    short: "Priority off",
    icon: "SlidersHorizontal",
  },
] as const;

export const reviewOptions = [
  { value: "helpful", label: "Helpful", icon: "CircleCheck" },
  { value: "mixed", label: "Mixed", icon: "Minus" },
  { value: "unhelpful", label: "Unhelpful", icon: "CircleX" },
] as const;

type Rating = NonNullable<FindingFeedback["rating"] | Feedback["rating"]>;

export function RatingField<T extends Rating>({
  label,
  options,
  rating,
  note,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly { value: T; label: string; short?: string; icon: string }[];
  rating: T | null;
  note: string;
  onChange: (rating: T | null, note: string) => void;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? Boolean(note);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (expanded) field.current?.focus();
  }, [expanded]);
  const id = useId();
  const noteAction = open ? "Hide note" : note ? "Edit note" : "Add note";
  return (
    <FieldGroup className="w-full min-w-0 gap-2 @container/rating">
      <Field orientation="horizontal" className="min-w-0 gap-1.5">
        <ToggleGroup
          type="single"
          spacing={0}
          variant="outline"
          size="sm"
          aria-label={label}
          value={rating ?? ""}
          disabled={disabled}
          onValueChange={(next) =>
            onChange(options.find((item) => item.value === next)?.value ?? null, note)
          }
          className="min-w-0 max-w-full @max-[30rem]/rating:flex-1"
        >
          {options.map((option) => (
            <ToggleGroupItem
              key={option.value}
              value={option.value}
              title={option.label}
              aria-label={option.label}
              className="min-w-11 shrink max-md:min-h-11 pointer-coarse:min-h-11 @max-[30rem]/rating:grow"
            >
              <Icon name={option.icon} aria-hidden className="@max-[30rem]/rating:hidden" />
              {option.short ? (
                <>
                  <span className="truncate @max-[25rem]/rating:hidden">{option.label}</span>
                  <span className="truncate @min-[25rem]/rating:hidden">{option.short}</span>
                </>
              ) : (
                <span className="truncate">{option.label}</span>
              )}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Button
          type="button"
          size="sm"
          variant="plain"
          aria-label={`${noteAction} · ${label}`}
          aria-expanded={open}
          aria-controls={id}
          className="shrink-0 max-md:h-11 pointer-coarse:h-11 @max-[30rem]/rating:w-11 @max-[30rem]/rating:px-0"
          onClick={() => setExpanded(!open)}
        >
          <Icon
            name={note ? "MessageSquare" : "MessageSquarePlus"}
            data-icon="inline-start"
            aria-hidden
          />
          <span className="@max-[30rem]/rating:hidden">{noteAction}</span>
        </Button>
      </Field>
      {open ? (
        <Field>
          <FieldLabel htmlFor={id} className="sr-only">
            Note · {label}
          </FieldLabel>
          <Textarea
            ref={field}
            id={id}
            rows={2}
            value={note}
            disabled={disabled}
            maxLength={MAX_NOTE}
            placeholder="What should SlopCop do differently?"
            className="max-h-36 min-h-16 resize-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onChange={(event) => {
              setExpanded(true);
              onChange(rating, event.target.value);
            }}
          />
        </Field>
      ) : null}
    </FieldGroup>
  );
}

const categories = new Set(
  Object.entries(REVIEW_CATEGORIES).map(([key, name]) =>
    key === name ? name : `${key} · ${name}`,
  ),
);

/** Pull only SlopCop's own two tags out of the prose. Older notes can
 * start with arbitrary inline code, including a file path. */
function splitTags(comment: ReviewComment) {
  const text = comment.body ?? comment.bodyExcerpt;
  const tags = /^`P([0-3])`\s*(?:`([^`\n]+)`\s*)?/.exec(text);
  const priority = comment.priority ?? (tags ? Math.min(2, Number(tags[1])) : null);
  if (!tags) return { priority, category: null, text };
  const category = categories.has(tags[2]) ? tags[2] : null;
  return { priority, category, text: text.slice(category ? tags[0].length : 4).trimStart() };
}

export function CommentLink({ url }: { url: string | null }) {
  if (!url?.startsWith("https://github.com/")) return null;
  return (
    <Button size="icon-sm" variant="ghost" tone="muted" asChild>
      <UrlLink href={url} aria-label="Open comment on GitHub" title="Open comment on GitHub">
        <Icon name="ArrowUpRight" aria-hidden />
      </UrlLink>
    </Button>
  );
}

export function CommentBody({ text, excerpt }: { text: string; excerpt: boolean }) {
  return (
    <div className="min-w-0 text-sm leading-relaxed wrap-anywhere">
      {excerpt ? <p>{text || "No saved text."}</p> : <Markdown content={text} />}
    </div>
  );
}

function FindingHeader({
  comment,
  priority,
  category,
  location,
}: {
  comment: ReviewComment;
  priority: number | null;
  category: string | null;
  location: string;
}) {
  return (
    <CardHeader className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        {priority !== null ? (
          <Badge variant={priority === 0 ? "danger" : priority === 1 ? "warning" : "info"}>
            P{priority}
          </Badge>
        ) : null}
        {category ? (
          <span className="truncate text-xs text-muted-foreground" title={category}>
            {category}
          </span>
        ) : null}
        {comment.attribution !== "marker" ? <Badge variant="warning">Unverified</Badge> : null}
        <span className="flex-1" />
        <CommentLink url={comment.url} />
      </div>
      <CardTitle title={location}>
        <TruncateStart className="font-mono">{location}</TruncateStart>
      </CardTitle>
    </CardHeader>
  );
}

export const FindingCard = memo(function FindingCard({
  comment,
  item,
  onChange,
  disabled,
}: {
  comment: ReviewComment;
  item?: FindingFeedback;
  onChange: (value: FindingFeedback) => void;
  disabled: boolean;
}) {
  const { priority, category, text } = splitTags(comment);
  const { githubId, path, line, diffHunk } = comment;
  const location = path ? `${path}${line === null ? "" : `:${line}`}` : "Inline finding";
  return (
    <Card size="sm" className="min-w-0">
      <FindingHeader
        location={location}
        comment={comment}
        category={category}
        priority={priority}
      />
      <CardContent className="flex min-w-0 flex-col gap-3">
        <CommentBody text={text} excerpt={comment.body === null} />
        {diffHunk && path ? (
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="group/code max-md:min-h-11 pointer-coarse:min-h-11"
              >
                <Icon name="FileDiff" data-icon="inline-start" aria-hidden />
                Code context
                <Icon
                  name="ChevronDown"
                  data-icon="inline-end"
                  aria-hidden
                  className="group-data-[state=open]/code:rotate-180"
                />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-2 max-h-72 overflow-auto rounded-md border border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                <Diff path={path} patch={diffHunk} view="unified" overflow="wrap" />
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </CardContent>
      {githubId ? (
        <CardFooter>
          <RatingField
            label={location}
            options={findingOptions}
            rating={item?.rating ?? null}
            note={item?.note ?? ""}
            disabled={disabled}
            onChange={(rating, note) => onChange({ githubId, rating, note })}
          />
        </CardFooter>
      ) : null}
    </Card>
  );
});
