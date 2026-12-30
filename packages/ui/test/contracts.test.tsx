import { describe, expect, test } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, BorderedButton, CompactButton } from "../src/button";
import { Input, BorderedInput } from "../src/input";
import { cn } from "../src/utils";
import { Separator } from "../src/separator";

describe("shared control compatibility", () => {
  test("compact controls stay non-submitting", () => {
    const html = renderToStaticMarkup(<CompactButton size="xs">Close</CompactButton>);
    expect(html).toContain('type="button"');
  });
  test("asChild retains link semantics", () => {
    const html = renderToStaticMarkup(
      <Button asChild>
        <a href="#target">Open</a>
      </Button>,
    );
    expect(html?.startsWith("<a ")).toBe(true);
    expect(html).not.toContain("<button");
  });
  test("cn resolves conflicting utilities", () => {
    expect(cn("h-8", false, "h-10")).toBe("h-10");
  });
});

describe("shared surfaces", () => {
  test("a decorative Separator is hidden from assistive technology", () => {
    expect(renderToStaticMarkup(<Separator />)).toContain('role="none"');
    const labelled = renderToStaticMarkup(<Separator orientation="vertical" decorative={false} />);
    expect(labelled).toContain('role="separator"');
    expect(labelled).toContain('aria-orientation="vertical"');
  });
});

describe("theme control roles", () => {
  test("controls name their role so themes adapt them like bb's own", () => {
    expect(renderToStaticMarkup(<Button>Save</Button>)).toContain('data-bb-control="primary"');
    expect(renderToStaticMarkup(<Button variant="outline">Cancel</Button>)).toContain(
      'data-bb-control="outline"',
    );
    expect(renderToStaticMarkup(<Button variant="secondary">More</Button>)).toContain(
      'data-bb-control="secondary"',
    );
    expect(renderToStaticMarkup(<Button variant="ghost">Menu</Button>)).toContain(
      'data-bb-control="ghost"',
    );
    expect(renderToStaticMarkup(<CompactButton variant="ghost">Menu</CompactButton>)).toContain(
      'data-bb-control="ghost"',
    );
    expect(
      renderToStaticMarkup(<CompactButton variant="outline">Edit</CompactButton>),
    ).not.toContain("data-bb-control");
    expect(renderToStaticMarkup(<CompactButton>Send</CompactButton>)).toContain(
      'data-bb-control="primary"',
    );
    expect(renderToStaticMarkup(<Input />)).toContain('data-bb-control="field"');
  });
  test("a caller's own fill opts out, and bordered profiles keep their edge", () => {
    expect(renderToStaticMarkup(<Button className="bg-transparent">Save</Button>)).not.toContain(
      "data-bb-control",
    );
    expect(
      renderToStaticMarkup(<BorderedButton variant="outline">Save</BorderedButton>),
    ).not.toContain("data-bb-control");
    expect(renderToStaticMarkup(<BorderedInput />)).not.toContain("data-bb-control");
  });
});
