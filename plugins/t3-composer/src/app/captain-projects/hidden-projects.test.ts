// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { HiddenProjects, PERSONAL_PROJECT_ID } from "./hidden-projects";

const CACHE_KEY = `t3-composer.captain-project-ids:${location.origin}`;

beforeEach(() => localStorage.clear());

describe("fallbackFor", () => {
  const hiding = (...ids: string[]) => {
    const projects = new HiddenProjects();
    projects.publish(ids);
    return projects;
  };

  it("leaves a visible or unresolved project alone", () => {
    expect(hiding("proj_captains").fallbackFor("proj_a")).toBeNull();
    expect(hiding("proj_captains").fallbackFor(null)).toBeNull();
    expect(hiding().fallbackFor("proj_captains")).toBeNull();
  });

  it("moves a remembered Captains project to the personal project", () => {
    expect(hiding("proj_captains").fallbackFor("proj_captains")).toBe(PERSONAL_PROJECT_ID);
  });

  it("moves back to the last visible project when there is one", () => {
    const projects = hiding("proj_captains");
    projects.rememberVisible("proj_a");
    expect(projects.fallbackFor("proj_captains")).toBe("proj_a");
  });

  it("never moves to a project that is itself hidden", () => {
    const projects = hiding("proj_c1", "proj_c2");
    projects.rememberVisible("proj_c2");
    expect(projects.fallbackFor("proj_c1")).toBe(PERSONAL_PROJECT_ID);
  });
});

describe("publish", () => {
  it("dedupes, and tells listeners only about a real change", () => {
    const projects = new HiddenProjects();
    const listener = vi.fn();
    projects.subscribe(listener);
    projects.publish(["proj_b", "proj_a", "proj_b"]);
    expect(projects.ids()).toEqual(["proj_a", "proj_b"]);
    projects.publish(["proj_a", "proj_b"]);
    expect(listener).toHaveBeenCalledTimes(1);
    projects.publish([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps the ids for the next page load on this server", () => {
    new HiddenProjects().publish(["proj_captains"]);
    const next = new HiddenProjects();
    expect(next.ids()).toEqual(["proj_captains"]);
    expect(Object.keys(localStorage)).toEqual([CACHE_KEY]);
    next.publish([]);
    expect(new HiddenProjects().ids()).toEqual([]);
  });

  it("ignores a cache it cannot read", () => {
    localStorage.setItem(CACHE_KEY, "{not json");
    expect(new HiddenProjects().ids()).toEqual([]);
  });
});
