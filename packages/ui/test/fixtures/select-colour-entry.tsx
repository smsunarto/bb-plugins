// Browser fixture for select-colour.test.ts: the kit's select with and without a value, plain and
// with a caller's own colour.
import { createRoot } from "react-dom/client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../src/select";

const pick = (name: string, value?: string, className?: string) => (
  <Select defaultValue={value}>
    <SelectTrigger aria-label={name} className={className}>
      <SelectValue placeholder="Choose…" />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value="mac">Mac</SelectItem>
    </SelectContent>
  </Select>
);

// Each sits in text of the other colour, so none passes by taking its parent's.
createRoot(document.getElementById("root")!).render(
  <>
    {pick("empty")}
    {pick("own colour, empty", undefined, "text-warning")}
    <div className="text-muted-foreground">
      {pick("chosen", "mac")}
      {pick("own colour", "mac", "text-warning")}
    </div>
  </>,
);
