// @vitest-environment jsdom
// A template save whose answer is lost, while the saved template changes elsewhere: the draft in
// the composer is then the only copy of its text.
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import Database from "better-sqlite3";
import { expect, it, vi } from "vite-plus/test";
import { templateLibrary } from "../../server/templates";
import { resetWindow } from "../../../test/reset-window";
import { stashComposerDraft } from "./draft-templates";

it.each(["edit", "delete"])(
  "keeps the only draft after a remote %s and repeated retries, and saves a changed one as its own",
  async (action) => {
    resetWindow();
    const library = templateLibrary(new Database(":memory:"));
    const replace = vi.fn((next: (current: ComposerDraftSnapshot) => ComposerDraftReplacement) => {
      composer.draft = { ...composer.draft, ...next(composer.draft) };
    });
    const composer = {
      key: action,
      draft: { text: "game", mentions: [], attachments: [] },
      scope: { kind: "thread", threadId: "thr_1", projectId: "proj_1", environmentId: "env_1" },
      selection: null,
      replace,
    } as unknown as PluginComposerApi & { draft: PluginComposerApi["draft"] };
    const mutate = vi.fn(async (change: Parameters<typeof library.changeTemplates>[0]) =>
      library.changeTemplates(change),
    );
    const showError = vi.fn();
    const save = () => stashComposerDraft({ composer, mutate, showError });

    mutate.mockImplementationOnce(async (change) => {
      library.changeTemplates(change);
      throw new Error("lost reply");
    });
    expect(await save()).toBe(false);
    const { id, revision } = library.templates()[0]!;
    library.changeTemplates(
      action === "delete"
        ? { type: "delete", id, revision }
        : { type: "edit", id, revision, title: "game", text: "other" },
    );
    const remote = library.templates();

    for (let retry = 0; retry < 2; retry++) {
      expect(await save()).toBe(false);
      expect(showError).toHaveBeenLastCalledWith(expect.stringContaining("Save conflict"));
      expect(composer.draft.text).toBe("game");
      expect(replace).not.toHaveBeenCalled();
      expect(library.templates()).toEqual(remote);
    }

    composer.draft = { ...composer.draft, text: "new draft" };
    expect(await save()).toBe(true);
    expect(library.templates().slice(1)).toEqual(remote);
    expect(library.templates()[0]?.id).not.toBe(id);
  },
);
