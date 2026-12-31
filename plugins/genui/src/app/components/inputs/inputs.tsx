import { Checkbox } from "@bb-plugins/ui/checkbox";
import { Input as InputField } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import {
  Select as SelectRoot,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Slider as SliderControl } from "@bb-plugins/ui/slider";
import { Switch } from "@bb-plugins/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { cn } from "@bb-plugins/ui/utils";
import { useId, useState } from "react";
import type { PropsOf, Value } from "../../../core/language/types";
import { toNumber } from "../../../core/language/values";
import { keepTyping } from "../../block/keepTyping";
import { useUiRuntime } from "../../block/runtime";
import { finiteNumber, formatNumber, isScalar, list, text } from "../../block/values";
import { CAPTION, CAPTION_LINE, ROW_TARGET } from "../kit/styles";
import { Radio } from "./fields";
import { FieldValidationMessage, useFieldValidation } from "./fieldValidation";

export function Slider({ props }: { props: PropsOf<"Slider"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const { value: binding, min } = props;
  const max = Math.max(min, props.max);
  // Integer bounds step by 1; fractional ranges get 100 stops.
  const step =
    props.step ?? (Number.isInteger(min) && Number.isInteger(max) ? 1 : (max - min) / 100);
  const current = finiteNumber(binding.value) ?? min;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Slider");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex h-5 items-center justify-between gap-3 text-xs">
        <Label
          id={`${id}-label`}
          className="truncate text-xs font-normal leading-5 text-muted-foreground"
        >
          {label}
        </Label>
        <span className="text-sm font-semibold leading-5 tabular-nums text-foreground">
          {formatNumber(current)}
        </span>
      </div>
      <SliderControl
        id={id}
        min={min}
        max={max}
        step={step}
        value={[current]}
        thumbLabel={label === null ? binding.name : undefined}
        thumbLabelledBy={label === null ? undefined : `${id}-label`}
        onValueChange={([next]) => {
          validation.touch();
          if (next !== undefined) setValue(binding.name, next);
        }}
        className="my-1 max-md:my-0 max-md:min-h-11 pointer-coarse:my-0 pointer-coarse:min-h-11"
      />
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

export function Toggle({ props }: { props: PropsOf<"Toggle"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  const on = Boolean(binding.value);
  const validation = useFieldValidation(binding.value, props.checks, "Toggle");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {/* On touch the whole 44px row toggles: the label's overlay covers the switch and its text. */}
      <div className="relative flex w-fit max-w-full items-center gap-2 self-start max-md:min-h-11 pointer-coarse:min-h-11">
        <Switch
          id={id}
          checked={on}
          size="default"
          aria-invalid={validation.showError || undefined}
          aria-describedby={validation.showError ? validation.errorId : undefined}
          onCheckedChange={(next) => {
            validation.touch();
            setValue(binding.name, next);
          }}
          {...keepTyping}
        />
        <Label
          htmlFor={id}
          {...keepTyping}
          className={cn(
            "min-w-0 cursor-pointer truncate text-sm font-normal leading-5 text-foreground",
            ROW_TARGET,
          )}
        >
          {props.label}
        </Label>
      </div>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

/** Segments fit a few short labels; long or many options read better as Radio's vertical list. */
const SEGMENT_MAX_OPTIONS = 5;

const SEGMENT_MAX_LABEL = 24;

const SEGMENT_MAX_TOTAL = 60;

export function Choice({ props }: { props: PropsOf<"Choice"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const options = props.options;
  const validation = useFieldValidation(binding.value, props.checks, "Choice");
  const labels = options.map((option) => (isScalar(option) ? String(option) : null));
  const fits =
    options.length <= SEGMENT_MAX_OPTIONS &&
    labels.every((text) => text !== null && text.length <= SEGMENT_MAX_LABEL) &&
    labels.join("").length <= SEGMENT_MAX_TOTAL;
  if (!fits) return <Radio props={props} />;
  const label = props.label ?? null;
  const scalars = options.filter(isScalar);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {label === null ? null : (
        <span id={labelId} className="text-xs leading-5 text-muted-foreground">
          {label}
        </span>
      )}
      <ToggleGroup
        type="single"
        aria-labelledby={label === null ? undefined : labelId}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        // Options are positional: the same value may repeat, and any scalar round-trips.
        value={String(scalars.findIndex((option) => option === binding.value))}
        onValueChange={(next) => {
          validation.touch();
          // A press on the chosen option would clear it; a choice keeps one.
          if (next !== "") setValue(binding.name, scalars[Number(next)] ?? null);
        }}
        className={cn(
          "w-fit max-w-full flex-wrap justify-start gap-1 rounded-lg bg-surface-recessed p-1",
          validation.showError && "ring-1 ring-destructive/60",
        )}
      >
        {scalars.map((option, index) => (
          <ToggleGroupItem
            key={index}
            value={String(index)}
            {...keepTyping}
            className="h-6 min-w-0 px-3 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-[13px] font-normal data-[state=on]:font-medium"
          >
            {option === null ? "None" : String(option)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

export function Input({ props }: { props: PropsOf<"Input"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  const label = props.label ?? null;
  const placeholder = props.placeholder ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Input");
  // Local (bb-plugins): a state declared as a number stays a number while the
  // text reads as one ("2,300" is 2300), so arithmetic on it keeps working;
  // the field keeps the text as typed until the state changes elsewhere.
  const [draft, setDraft] = useState<string | null>(null);
  const shown =
    draft !== null && text(toNumber(draft) ?? draft) === text(binding.value)
      ? draft
      : text(binding.value);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <Label htmlFor={id} className={cn(CAPTION, "font-normal")}>
          {label}
        </Label>
      )}
      <InputField
        id={id}
        type="text"
        value={shown}
        placeholder={placeholder ?? undefined}
        aria-label={label === null ? (placeholder ?? binding.name) : undefined}
        aria-required={validation.required || undefined}
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        onBlur={validation.touch}
        onChange={(event) => {
          const typed = event.currentTarget.value;
          if (binding.number !== true) return setValue(binding.name, typed);
          setDraft(typed);
          setValue(binding.name, toNumber(typed) ?? typed);
        }}
        className={cn(
          "h-8 px-2 text-[13px] placeholder:text-subtle-foreground",
          validation.showError && "border-destructive/60",
        )}
      />
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

/** BB's dropdown as a field; option values are positions, so any scalar round-trips. */
export function Select({ props }: { props: PropsOf<"Select"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Select");
  const options = props.options.filter(isScalar);
  const selected = options.findIndex((option) => option === binding.value);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <Label htmlFor={id} className={cn(CAPTION, "font-normal")}>
          {label}
        </Label>
      )}
      <SelectRoot
        value={selected < 0 ? "" : String(selected)}
        onValueChange={(next) => {
          validation.touch();
          setValue(binding.name, options[Number(next)] ?? null);
        }}
      >
        <SelectTrigger
          id={id}
          aria-label={label === null ? binding.name : undefined}
          aria-required={validation.required || undefined}
          aria-invalid={validation.showError || undefined}
          aria-describedby={validation.showError ? validation.errorId : undefined}
          onBlur={validation.touch}
          className={cn(
            "h-8 min-w-0 pl-2 pr-2 text-[13px]",
            validation.showError && "border-destructive/60",
          )}
        >
          <SelectValue placeholder="Choose…" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map((option, index) => (
              // Options are positional; the same value may repeat.
              <SelectItem key={index} value={String(index)}>
                {option === null ? "None" : String(option)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </SelectRoot>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

/** Checkboxes over a list state: ticking adds the option (in option order), unticking removes it. */
export function Checklist({ props }: { props: PropsOf<"Checklist"> }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const label = props.label ?? null;
  const validation = useFieldValidation(binding.value, props.checks, "Checklist");
  const options = props.options.filter(isScalar);
  const picked = list(binding.value);
  const toggle = (option: Value) => {
    validation.touch();
    setValue(
      binding.name,
      picked.includes(option)
        ? picked.filter((value) => value !== option)
        : [
            ...options.filter((candidate) => candidate === option || picked.includes(candidate)),
            // Values the spec preset that are not options stay, after the options.
            ...picked.filter((value) => !options.some((candidate) => candidate === value)),
          ],
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === null ? null : (
        <span id={labelId} className={CAPTION_LINE} title={label}>
          {label}
        </span>
      )}
      <div
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a fieldset brings a border, padding and a minimum width of its own
        role="group"
        aria-labelledby={label === null ? undefined : labelId}
        // oxlint-disable-next-line jsx-a11y/role-supports-aria-props -- the boxes share one error
        aria-invalid={validation.showError || undefined}
        aria-describedby={validation.showError ? validation.errorId : undefined}
        className="-mx-1 flex min-w-0 flex-col"
      >
        {options.map((option, index) => {
          const checked = picked.includes(option);
          const id = `${labelId}-${index}`;
          return (
            <div
              // Options are positional; the same value may repeat.
              key={index}
              className="relative flex w-fit max-w-full items-start gap-2 rounded-md px-1 py-1 max-md:py-3 pointer-coarse:py-3 transition-colors duration-150 hover:bg-surface-recessed"
            >
              <Checkbox
                id={id}
                checked={checked}
                onCheckedChange={() => toggle(option)}
                {...keepTyping}
                className="mt-0.5"
              />
              <Label
                htmlFor={id}
                {...keepTyping}
                title={option === null ? undefined : String(option)}
                className={cn(
                  "min-w-0 cursor-pointer truncate text-sm font-normal leading-5 text-foreground",
                  ROW_TARGET,
                )}
              >
                {option === null ? "None" : String(option)}
              </Label>
            </div>
          );
        })}
      </div>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}
