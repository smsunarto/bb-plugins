import { expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

// The DOM must exist before the testing library is evaluated.
installDom();
const { fireEvent, render, waitFor } = await import("@testing-library/react");
const { useEffect, useState } = await import("react");
void mock.module("./new-dialogs.tsx", () => {
  throw new Error("offline");
});
const { NewSkillDialog } = await import("./dialogs.tsx");

test("a form that can't load closes and hands the focus back", async () => {
  let closed = 0;
  function Page() {
    const [asked, setAsked] = useState(false);
    const [open, setOpen] = useState(false);
    // As Radix does, the menu goes in the commit after the one that opens the form.
    useEffect(() => {
      if (open) setAsked(false);
    }, [open]);
    return (
      <>
        <button type="button" id="more" onClick={() => setAsked(true)}>
          More
        </button>
        {asked && (
          <div role="menu" aria-labelledby="more">
            <button type="button" role="menuitem" onClick={() => setOpen(true)}>
              New skill
            </button>
          </div>
        )}
        <NewSkillDialog
          open={open}
          onClose={() => {
            closed += 1;
            setOpen(false);
          }}
        />
      </>
    );
  }
  const page = render(<Page />);
  const more = page.getByRole("button", { name: "More" });
  fireEvent.click(more);
  const item = page.getByRole("menuitem", { name: "New skill" });
  item.focus();
  fireEvent.click(item);
  await waitFor(() => expect(closed).toBe(1));
  await waitFor(() => expect(document.activeElement === more).toBe(true));
});
