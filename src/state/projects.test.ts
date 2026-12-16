import { describe, expect, it } from "vitest";
import type { Project, ProjectClip } from "../api/types";
import { demoSnapshot } from "../api/mock/data";
import { createMockBackend } from "../api/mock/mock-backend";
import { newProject, newSource, newSpace } from "./factories";
import {
  captureBucket,
  matchingProjects,
  matchesCaptureTime,
  nextProjectColor,
  PROJECT_COLORS,
  projectRanges,
  withProjectRanges,
  validateProjectRanges,
  validateSourceDestination,
  projectsForSpace,
  sameProjectClip,
} from "./projects";
import { previewVars } from "../utils/template";
import { spaceProjects } from "./selectors";

const time = (date: string) => Date.parse(date);
const range = (
  name: string,
  start: string,
  end = start,
): Project & { start_time: number; end_time: number } => ({
  ...newProject(newSpace("Space", 0), name),
  granularity: "minute",
  range_is_exact: false,
  start_time: time(start),
  end_time: time(end),
});

describe("explicit clip selections", () => {
  const clip: ProjectClip = {
    device_id: "card",
    path: "DCIM/Trip A/Clip.MP4",
    size: 100,
    modified_ms: 12,
    capture_time: 100,
  };

  it("overrides overlapping dates only for the selected file and respects source scope", () => {
    const snapshot = demoSnapshot();
    const space = snapshot.spaces[0];
    const source = newSource(space.id, "card", 0);
    const dated = { ...newProject(space, "Dated"), start_time: 0, end_time: 200 };
    const owner = { ...newProject(space, "Clips"), clip_selections: [{ files: [clip] }] };
    snapshot.projects = [dated, owner];
    expect(matchingProjects(snapshot, source, 100, clip)).toEqual([owner]);
    expect(matchingProjects(snapshot, source, null, clip)).toEqual([owner]);
    expect(matchingProjects(snapshot, source, 100, { ...clip, path: "DCIM/Other.MP4" })).toEqual([dated]);
    source.project_scope = { mode: "selected", project_ids: [dated.id] };
    expect(matchingProjects(snapshot, source, 100, clip)).toEqual([]);
    source.project_scope = { mode: "all" };
    owner.clip_selections = [];
    expect(matchingProjects(snapshot, source, 100, clip)).toEqual([dated]);
  });

  it("uses portable device identity or known content identity, not timestamps or filenames alone", () => {
    expect(sameProjectClip(clip, { ...clip })).toBe(true);
    for (const patch of [
      { device_id: "other" },
      { path: "DCIM/Trip A/clip.MP4" },
      { path: "DCIM\\Trip A\\Clip.MP4" },
      { size: 101 },
      { modified_ms: 13 },
    ]) {
      expect(sameProjectClip(clip, { ...clip, ...patch })).toBe(false);
    }
    const hashed = { ...clip, file_id: "blake3:original" };
    expect(
      sameProjectClip(hashed, { ...clip, device_id: "backup", path: "Copy.MP4", file_id: hashed.file_id }),
    ).toBe(true);
    expect(sameProjectClip(hashed, { ...clip, file_id: "blake3:changed" })).toBe(false);
  });

  it("persists reassignment without changing date ranges or unrelated selections", async () => {
    const backend = createMockBackend();
    const snapshot = await backend.getSnapshot();
    const space = snapshot.spaces[0];
    const other = { ...clip, path: "DCIM/Other.MP4" };
    const old = {
      ...newProject(space, "Old"),
      start_time: 0,
      end_time: 200,
      clip_selections: [{ files: [clip, other] }],
    };
    const owner = { ...newProject(space, "New"), clip_selections: [{ files: [clip] }] };
    await backend.saveEntity("project", old);
    await backend.saveEntity("project", owner);
    const saved = await backend.getSnapshot();
    expect(saved.projects.find((project) => project.id === old.id)).toEqual({
      ...old,
      clip_selections: [{ files: [other] }],
    });
    expect(saved.projects.find((project) => project.id === owner.id)?.clip_selections).toEqual(
      owner.clip_selections,
    );
    await backend.saveEntity("project", { ...owner, clip_selections: [] });
    const removed = await backend.getSnapshot();
    expect(
      matchingProjects(removed, newSource(space.id, "card", 0), 100, clip).map((project) => project.id),
    ).toContain(old.id);
  });
});

describe("global project modes", () => {
  it("defaults to isolated local lists and promotes all projects without changing their identity", async () => {
    const backend = createMockBackend();
    const before = await backend.getSnapshot();
    const space = before.spaces[0];
    const own = projectsForSpace(before, space.id);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((project) => !project.global)).toBe(true);
    await backend.saveEntity("project", { ...own[0], archived: true });
    await backend.saveEntity("space", { ...space, use_global_projects: true });
    const promoted = await backend.getSnapshot();
    expect(projectsForSpace(promoted, space.id).map((project) => project.id)).toEqual(own.map((p) => p.id));
    expect(promoted.projects.filter((p) => p.space_id === space.id).every((p) => p.global)).toBe(true);
    expect(promoted.projects.find((p) => p.id === own[0].id)).toEqual({
      ...own[0],
      archived: true,
      global: true,
    });
    for (const other of promoted.spaces.filter((item) => item.id !== space.id)) {
      expect(projectsForSpace(promoted, other.id).some((p) => own.some((item) => item.id === p.id))).toBe(
        false,
      );
    }
  });

  it("shares global projects, leaves them global on return to local, and clears only selected sources", async () => {
    const backend = createMockBackend();
    const before = await backend.getSnapshot();
    const first = before.spaces[0];
    const second = before.spaces[1];
    const source = before.sources.find((source) => source.space_id === first.id)!;
    const project = projectsForSpace(before, first.id)[0];
    await backend.saveEntity("source", {
      ...source,
      project_scope: { mode: "selected", project_ids: [project.id] },
    });
    await backend.saveEntity("space", { ...first, use_global_projects: true });
    await backend.saveEntity("space", { ...second, use_global_projects: true });
    const global = await backend.getSnapshot();
    expect(spaceProjects(global, first.id)).toEqual(spaceProjects(global, second.id));
    expect(global.sources.find((item) => item.id === source.id)?.project_scope).toEqual({
      mode: "selected",
      project_ids: [project.id],
    });
    const newGlobal = newProject(
      global.spaces.find((s) => s.id === second.id)!,
      "Shared new project",
    );
    await backend.saveEntity("project", newGlobal);
    await backend.saveEntity("space", { ...first, use_global_projects: false });
    const local = await backend.getSnapshot();
    expect(projectsForSpace(local, first.id)).toEqual([]);
    expect(projectsForSpace(local, second.id).some((p) => p.id === newGlobal.id)).toBe(true);
    expect(local.sources.find((item) => item.id === source.id)?.project_scope).toEqual({ mode: "none" });
    for (const other of before.sources.filter((item) => item.id !== source.id)) {
      expect(local.sources.find((item) => item.id === other.id)?.project_scope).toEqual(other.project_scope);
    }
    // A stale editor cannot demote a promoted project, even after its origin goes local.
    await backend.saveEntity("project", { ...project, name: "Shared rename" });
    const renamed = await backend.getSnapshot();
    expect(projectsForSpace(renamed, first.id)).toEqual([]);
    expect(projectsForSpace(renamed, second.id).find((p) => p.id === project.id)).toMatchObject({
      name: "Shared rename",
      global: true,
    });
    await backend.deleteEntity("space", first.id);
    expect(projectsForSpace(await backend.getSnapshot(), second.id).some((p) => p.id === project.id)).toBe(
      true,
    );
  });

  it("matches shared projects in another space while excluding local and archived projects", () => {
    const snapshot = demoSnapshot();
    const source = snapshot.sources[0];
    const space = snapshot.spaces.find((s) => s.id === source.space_id)!;
    const shared = { ...range("Shared", "2026-01-01T00:00:00Z"), global: true, space_id: "other" };
    snapshot.projects = [
      shared,
      { ...shared, id: "archived", archived: true },
      {
        ...shared,
        id: "local",
        global: false,
        space_id: space.id,
      },
    ];
    expect(matchingProjects(snapshot, source, shared.start_time).map((p) => p.id)).toEqual(["local"]);
    space.use_global_projects = true;
    expect(matchingProjects(snapshot, source, shared.start_time).map((p) => p.id)).toEqual([shared.id]);
    source.project_scope = { mode: "selected", project_ids: [shared.id] };
    expect(matchingProjects(snapshot, source, shared.start_time)).toEqual([shared]);
  });
});

describe("project default colors", () => {
  const space = newSpace("Space", 0);
  const projects = PROJECT_COLORS.map((color, index) => ({
    ...newProject(space, `Project ${index}`),
    color,
  }));

  it("excludes only the last three snapshot entries, including archived projects, case-insensitively", () => {
    const recent = [
      { ...projects[0], name: "Z", color: PROJECT_COLORS[0].toLowerCase() },
      { ...projects[1], name: "A", archived: true },
      { ...projects[2], name: "B" },
    ];
    expect(nextProjectColor([...projects, ...recent], () => 0)).toBe(PROJECT_COLORS[3].toLowerCase());
    expect(nextProjectColor(projects, () => 0)).toBe(PROJECT_COLORS[0].toLowerCase());
  });

  it("selects every remaining palette option through equal random intervals", () => {
    const remaining = PROJECT_COLORS.slice(3);
    remaining.forEach((color, index) => {
      expect(nextProjectColor(projects.slice(0, 3), () => (index + 0.5) / remaining.length)).toBe(
        color.toLowerCase(),
      );
    });
  });

  it("handles zero, one, and two prior projects without excluding extra colors", () => {
    for (let count = 0; count < 3; count++) {
      expect(nextProjectColor(projects.slice(0, count), () => 0)).toBe(PROJECT_COLORS[count].toLowerCase());
    }
  });

  it("generates a valid distinct color for exhausted, empty, or invalid palettes", () => {
    const exhausted = PROJECT_COLORS.slice(0, 3);
    const generated = nextProjectColor(projects.slice(0, 3), () => 0, exhausted);
    expect(generated).toMatch(/^#[0-9a-f]{6}$/);
    expect(exhausted.map((color) => color.toLowerCase())).not.toContain(generated);
    const generatedProjects = [0, 1, 2].reduce<Project[]>((recent) => {
      return [...recent, { ...projects[0], color: nextProjectColor(recent, () => 0, []) }];
    }, []);
    const next = nextProjectColor(generatedProjects, () => 0, ["invalid", "#123"]);
    expect(next).toMatch(/^#[0-9a-f]{6}$/);
    expect(generatedProjects.map((project) => project.color)).not.toContain(next);
  });

  it("never returns invalid data for an out-of-range random source or duplicate palette values", () => {
    for (const value of [-1, 1, 2, NaN, Infinity]) {
      expect(nextProjectColor([], () => value)).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(nextProjectColor([], () => 0.6, ["#FFFFFF", "#ffffff", "#000000"])).toBe("#000000");
  });
});

describe("project capture ranges", () => {
  it("matches independent mixed-precision ranges without filling gaps or duplicating project matches", () => {
    const first = range("First", "2026-01-01T12:34:00Z");
    const second = {
      start_time: time("2026-03-08T08:00:00Z"),
      end_time: time("2026-03-09T06:59:59.999Z"),
      granularity: "day" as const,
      range_is_exact: true,
    };
    const project = withProjectRanges(first, [...projectRanges(first), second, second]);
    expect(matchesCaptureTime(project, time("2026-01-01T12:34:59.999Z"))).toBe(true);
    expect(matchesCaptureTime(project, second.end_time)).toBe(true);
    expect(matchesCaptureTime(project, time("2026-02-01T00:00:00Z"))).toBe(false);
    expect(matchesCaptureTime(project, second.end_time + 1)).toBe(false);
    expect(() => validateProjectRanges([project], false)).not.toThrow();
    const snapshot = demoSnapshot();
    snapshot.projects = [{ ...project, space_id: snapshot.sources[0].space_id }];
    expect(matchingProjects(snapshot, snapshot.sources[0], second.start_time)).toHaveLength(1);
    expect(matchesCaptureTime({ ...project, capture_ranges: [] }, first.start_time)).toBe(false);
  });

  it("validates secondary ranges and overlap against other projects, not the gap", () => {
    const first = range("First", "2026-01-01T00:00:00Z");
    const second = range("Second", "2026-03-01T00:00:00Z");
    const project = withProjectRanges(first, [...projectRanges(first), ...projectRanges(second)]);
    expect(() => validateProjectRanges([project, second], false)).toThrow("overlap");
    expect(() => validateProjectRanges([project, { ...second, archived: true }], false)).not.toThrow();
    expect(() => validateProjectRanges([project, range("Gap", "2026-02-01T00:00:00Z")], false)).not.toThrow();
    expect(() =>
      validateProjectRanges([
        withProjectRanges(first, [...projectRanges(first), { start_time: 100, end_time: null }]),
      ]),
    ).toThrow("both");
    expect(() =>
      validateProjectRanges([
        withProjectRanges(first, [{ start_time: 200, end_time: 100, range_is_exact: true }]),
      ]),
    ).toThrow("after");
  });

  it("defaults remain compatible with legacy snapshots and new factories", () => {
    const space = newSpace("Space", 0);
    expect(space.allow_project_overlap).toBe(true);
    expect(newSource(space.id, "card", 0).project_scope).toEqual({ mode: "all" });
    const project = newProject(space, "Trip");
    expect(project).toMatchObject({
      start_time: null,
      end_time: null,
      granularity: "day",
      range_is_exact: true,
      color: "#3b82f6",
    });
    expect(matchesCaptureTime(project, time("2026-01-01T00:00:00Z"))).toBe(false);
  });

  it("includes the entire final minute, day and year bucket", () => {
    const project = range("Trip", "2026-01-01T12:34:00Z");
    expect(matchesCaptureTime(project, time("2026-01-01T12:34:59.999Z"))).toBe(true);
    expect(matchesCaptureTime(project, time("2026-01-01T12:35:00Z"))).toBe(false);
    project.granularity = "day";
    expect(matchesCaptureTime(project, time("2026-01-01T23:59:59.999Z"))).toBe(true);
    project.granularity = "year";
    expect(matchesCaptureTime(project, time("2026-12-31T23:59:59.999Z"))).toBe(true);
    expect(matchesCaptureTime(project, time("2027-01-01T00:00:00Z"))).toBe(false);
    expect(matchesCaptureTime(project, null)).toBe(false);
    expect(captureBucket(-1)).toBe(-60000);
  });

  it("matches explicit local-day UTC boundaries without rebucketing, including DST and mixed overlaps", () => {
    const project = {
      ...range("Local day", "2026-03-08T08:00:00Z", "2026-03-09T06:59:59.999Z"),
      granularity: "day" as const,
      range_is_exact: true,
    };
    for (const bound of [project.start_time, project.end_time]) {
      expect(matchesCaptureTime(project, bound)).toBe(true);
    }
    expect(matchesCaptureTime(project, project.start_time - 1)).toBe(false);
    expect(matchesCaptureTime(project, project.end_time + 1)).toBe(false);
    expect(() =>
      validateProjectRanges([project, range("Legacy minute", "2026-03-09T06:59:00Z")], false),
    ).toThrow("overlap");
    expect(() =>
      validateProjectRanges([project, range("Next minute", "2026-03-09T07:00:00Z")], false),
    ).not.toThrow();
    expect(() =>
      validateProjectRanges(
        [project, { ...project, id: "next", start_time: project.end_time, end_time: project.end_time + 1 }],
        false,
      ),
    ).toThrow("overlap");
  });

  it("rejects overlapping inclusive and mixed-granularity ranges only when disabled", () => {
    const a = range("a", "2026-01-01T10:00:00Z", "2026-01-01T12:00:00Z");
    const b = range("b", "2026-01-01T12:00:00Z", "2026-01-01T13:00:00Z");
    expect(() => validateProjectRanges([a, b])).not.toThrow();
    expect(() => validateProjectRanges([a, b], false)).toThrow("overlap");
    expect(() => validateProjectRanges([a, { ...b, archived: true }], false)).not.toThrow();
    b.start_time = time("2026-01-01T12:01:00Z");
    expect(() => validateProjectRanges([a, b], false)).not.toThrow();
    a.granularity = "day";
    expect(() => validateProjectRanges([a, b], false)).toThrow("overlap");
    expect(() => validateProjectRanges([{ ...a, end_time: null }])).toThrow("both");
  });

  it("matches all eligible projects or just selected IDs, never missing timestamps", () => {
    const snapshot = demoSnapshot();
    const source = snapshot.sources[0];
    const a = { ...range("a", "2026-01-01T12:00:00Z"), id: "a", space_id: source.space_id };
    const b = { ...a, id: "b", name: "b" };
    snapshot.projects = [
      a,
      b,
      { ...a, id: "archived", archived: true },
      { ...a, id: "foreign", space_id: "other" },
    ];
    const captureTime = a.start_time;
    expect(matchingProjects(snapshot, source, captureTime).map((p) => p.id)).toEqual(["a", "b"]);
    source.project_scope = { mode: "selected", project_ids: ["b"] };
    expect(matchingProjects(snapshot, source, captureTime).map((p) => p.id)).toEqual(["b"]);
    source.project_scope = { mode: "selected", project_ids: ["archived"] };
    expect(matchingProjects(snapshot, source, captureTime)).toEqual([]);
    expect(matchingProjects(snapshot, source, null)).toEqual([]);
    source.project_scope = { mode: "none" };
    expect(matchingProjects(snapshot, source, captureTime)).toEqual([]);
  });

  it("blocks project variables for none and does not leak defaults into unassigned paths", () => {
    const snapshot = demoSnapshot();
    const source = { ...snapshot.sources[0], project_scope: { mode: "none" } as const };
    const destination = snapshot.destinations[0];
    const space = snapshot.spaces[0];
    expect(() => validateSourceDestination(source, destination, space, snapshot.projects)).toThrow(
      "cannot use project variables",
    );
    expect(() =>
      validateSourceDestination(
        source,
        { ...destination, path_template: "{ client }" },
        space,
        snapshot.projects,
      ),
    ).toThrow();
    expect(() =>
      validateSourceDestination(
        source,
        { ...destination, path_template: "{year}/{source_name}" },
        space,
        snapshot.projects,
      ),
    ).not.toThrow();
    expect(previewVars(space, null)).not.toHaveProperty("client");
  });

  it("mock persistence rejects overlaps and none scope before mutation", async () => {
    const backend = createMockBackend();
    const snapshot = await backend.getSnapshot();
    const project = { ...snapshot.projects[0], start_time: 0, end_time: 60000 };
    await backend.saveEntity("project", project);
    await backend.saveEntity("project", { ...project, id: "overlap" });
    await expect(
      backend.saveEntity("space", { ...snapshot.spaces[0], allow_project_overlap: false }),
    ).rejects.toThrow("overlap");
    expect((await backend.getSnapshot()).spaces[0].allow_project_overlap).toBe(true);
    await expect(
      backend.saveEntity("source", { ...snapshot.sources[0], project_scope: { mode: "none" } }),
    ).rejects.toThrow("cannot use project variables");
    expect((await backend.getSnapshot()).sources[0].project_scope).toEqual({ mode: "all" });
  });
});
