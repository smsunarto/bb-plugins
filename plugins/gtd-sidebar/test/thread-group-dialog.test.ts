import assert from "node:assert/strict";
import { afterEach, it } from "vite-plus/test";
import { createElement, useState } from "react";
import { gtdSidebarRpcContract, type ThreadGroupRecord } from "../lib/rpc-contract.ts";
import { installInboxDomShims } from "./helpers.ts";

installInboxDomShims();
const { act, cleanup, fireEvent, screen, waitFor } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { useThreadGroups } = await import("../hooks/use-thread-groups.ts");
const { ThreadGroupDialog } = await import("../components/inbox/thread-group-dialog.tsx");

afterEach(cleanup);

const GROUP: ThreadGroupRecord = {
  id: "grp_release",
  name: "Release prep",
  icon: "Folder",
  collapsed: false,
  createdAt: 1,
  updatedAt: 1,
  threadIds: ["t1"],
};

/** The list's group names, and the edit dialog open on the first group. */
function Groups() {
  const api = useThreadGroups(true);
  const [open, setOpen] = useState(true);
  const group = api.groups[0];
  return createElement(
    "div",
    null,
    createElement("output", null, group?.name),
    createElement(
      "button",
      {
        type: "button",
        onClick: () => void api.updateGroup({ groupId: GROUP.id, collapsed: true }),
      },
      "Collapse",
    ),
    group === undefined
      ? null
      : createElement(ThreadGroupDialog, {
          request: open
            ? {
                seq: 1,
                mode: "edit",
                groupId: group.id,
                initialName: GROUP.name,
                initialIcon: group.icon,
              }
            : null,
          onClose: () => setOpen(false),
          onCreate: api.createGroup,
          onUpdate: api.editGroup,
        }),
  );
}

function mount() {
  let stored = GROUP;
  let fail = true;
  const sent: unknown[] = [];
  const slot = renderSlot(
    { component: Groups },
    {},
    {
      experimental_rpcContract: gtdSidebarRpcContract,
      pluginId: "gtd-sidebar",
      rpc: {
        listGroups: async () => ({ groups: [stored] }),
        updateGroup: async (input: { groupId: string; name?: string }) => {
          sent.push(input);
          if (fail) throw new Error("The server is not answering.");
          stored = { ...stored, ...input };
          return { group: stored, groups: [stored] };
        },
      } as never,
    },
  );
  return { slot, sent, recover: () => (fail = false) };
}

it("a failed edit keeps the dialog, the typed name and the error, then a second try saves", async () => {
  const { slot, sent, recover } = mount();
  const field = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "Release 1.4" } });
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Save" })));

  assert.equal((await screen.findByRole("alert")).textContent, "The server is not answering.");
  assert.equal(
    (screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value,
    "Release 1.4",
  );
  // The list takes back the name it showed early.
  await waitFor(() =>
    assert.equal(slot.container.querySelector("output")?.textContent, "Release prep"),
  );

  recover();
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Save" })));
  await waitFor(() => assert.equal(screen.queryByRole("dialog") === null, true));
  await waitFor(() =>
    assert.equal(slot.container.querySelector("output")?.textContent, "Release 1.4"),
  );
  assert.equal(sent.length, 2);
});

it("a failed collapse, which has no dialog, rejects nowhere", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => void rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const { slot, sent } = mount();
    await screen.findByRole("textbox", { name: "Name" });
    await act(async () => slot.container.querySelector<HTMLElement>("button")!.click());
    await waitFor(() => assert.equal(sent.length, 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
