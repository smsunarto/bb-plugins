import { expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { render } = await import("@testing-library/react");
const renderForm = ({ open }: { open: boolean }) => <div data-open={open} />;
void vi.doMock("./new-dialogs.tsx", () => ({
  NewSkillDialog: renderForm,
  NameDialog: renderForm,
}));
const { NewSkillDialog } = await import("./dialogs.tsx");

test("the form mounts on its first open and stays mounted for close and focus return", () => {
  const form = (open: boolean) => <NewSkillDialog open={open} onClose={() => {}} />;
  const page = render(form(false));
  expect(page.container.firstChild).toBeNull();
  page.rerender(form(true));
  const first = page.container.firstElementChild!;
  expect(first.getAttribute("data-open")).toBe("true");
  page.rerender(form(false));
  expect(page.container.firstElementChild).toBe(first);
  expect(first.getAttribute("data-open")).toBe("false");
  page.rerender(form(true));
  expect(page.container.firstElementChild).toBe(first);
  page.unmount();
});
