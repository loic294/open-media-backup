import { afterEach, describe, expect, it, vi } from "vitest";
import { demoCounts, demoOffline, demoSnapshot } from "../../api/mock/data";
import { mockStatus } from "../../api/mock/status";
import { store } from "../../state";
import { nextProjectColor, PROJECT_COLORS, projectRanges } from "../../state/projects";
import { OmbFlowBoard } from "./flow-board";
import { OmbProjectsPage } from "./projects-page";
import { OmbProjectPicker } from "./project-picker";
import { OmbSpaceHeader } from "./space-header";

async function until(condition: () => boolean) {
  for (let count = 0; count < 100; count++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Project page did not settle");
}

describe("project management page", () => {
  const previousSnapshot = store.snapshot;
  const previousDialogs = store.dialogs;
  let page: OmbProjectsPage | undefined;
  let picker: OmbProjectPicker | undefined;
  let board: OmbFlowBoard | undefined;
  let header: OmbSpaceHeader | undefined;

  afterEach(() => {
    page?.remove();
    picker?.remove();
    board?.remove();
    header?.remove();
    store.snapshot = previousSnapshot;
    store.dialogs = previousDialogs;
    store.status = null;
    vi.restoreAllMocks();
  });

  it("shows project management without a single active-project selector", async () => {
    store.snapshot = demoSnapshot();
    store.dialogs = [];
    picker = new OmbProjectPicker();
    document.body.append(picker);
    await picker.updateComplete;
    expect(picker.querySelector("details.dropdown")).toBeNull();
    [...picker.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Projects"))!
      .click();
    expect(store.dialogs.at(-1)).toMatchObject({ type: "projects" });
    [...picker.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("New project"))!
      .click();
    expect(store.dialogs.at(-1)).toMatchObject({ type: "project", projectId: null });
    page = new OmbProjectsPage();
    page.request = { type: "projects" };
    document.body.append(page);
    await page.updateComplete;
    expect(page.textContent).not.toContain("Active");
    expect(page.textContent).not.toContain("Use");
    expect(page.querySelector('[aria-label^="Use "]')).toBeNull();
  });

  it("shows shared projects from other spaces and clears the editor when returning to local", async () => {
    store.snapshot = demoSnapshot();
    const space = store.space!;
    space.use_global_projects = true;
    const project = store.snapshot.projects[0];
    store.snapshot.projects = [
      { ...project, id: "global", space_id: "other", name: "Shared project", global: true },
      { ...project, id: "hidden-local", space_id: space.id, name: "Hidden local", global: false },
    ];
    page = new OmbProjectsPage();
    page.request = { type: "projects" };
    document.body.append(page);
    await page.updateComplete;
    await page.querySelector("omb-modal")!.updateComplete;
    expect(page.textContent).toContain("Global projects");
    expect(page.textContent).toContain("Shared project");
    expect(page.textContent).not.toContain("Hidden local");
    expect(page.querySelector<HTMLInputElement>('[aria-label="Project name"]')?.value).toBe("Shared project");
    // A normal global-to-local transition has promoted the space's previous local projects.
    store.snapshot.projects = store.snapshot.projects.filter((p) => p.global);
    space.use_global_projects = false;
    store.dispatchEvent(new Event("change"));
    await page.updateComplete;
    await page.querySelector("omb-modal")!.updateComplete;
    expect(page.textContent).toContain("No projects in this space yet.");
    expect(page.querySelector('[aria-label="Project name"]')).toBeNull();
    expect(page.textContent).not.toContain("Shared project");
  });

  it("lays out the workspace header with space identity, pending status, and project actions", async () => {
    store.snapshot = demoSnapshot();
    store.dialogs = [];
    store.status = mockStatus(
      store.snapshot,
      store.snapshot!.projects[0].id,
      structuredClone(demoCounts),
      new Set(demoOffline),
    );
    header = new OmbSpaceHeader();
    document.body.append(header);
    await header.updateComplete;
    const text = header.textContent ?? "";
    expect(header.querySelector('omb-icon[name="plane"]')).not.toBeNull();
    expect(text).not.toContain("flow");
    expect(text).toContain("pending");
    expect(text.indexOf("pending")).toBeLessThan(text.indexOf("Projects"));
    expect(text.indexOf("Projects")).toBeLessThan(text.indexOf("New project"));
    expect([...header.querySelectorAll<HTMLButtonElement>("button")].at(-2)?.textContent).toContain(
      "Projects",
    );
    expect([...header.querySelectorAll<HTMLButtonElement>("button")].at(-1)?.textContent).toContain(
      "New project",
    );
  });

  it("omits the canvas connection hint", async () => {
    store.snapshot = demoSnapshot();
    board = new OmbFlowBoard();
    document.body.append(board);
    await board.updateComplete;
    expect(board.textContent).not.toContain("Drag from a source port onto a destination to connect");
  });

  it("creates projects with a random color using snapshot rather than alphabetical order", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    store.snapshot = demoSnapshot();
    const template = store.snapshot.projects[0];
    store.snapshot.projects = ["Z oldest", "A second", "B third", "C newest"].map((name, index) => ({
      ...template,
      id: `project-${index}`,
      name,
      color: PROJECT_COLORS[index],
    }));
    vi.spyOn(store.backend, "saveEntity").mockResolvedValue();
    vi.spyOn(store.backend, "saveSettings").mockResolvedValue();
    vi.spyOn(store.backend, "getWorkspaceStatus").mockResolvedValue({
      context: { spaceId: store.space!.id, projectId: null },
      flows: [],
      sources: [],
      destinations: [],
    });

    page = new OmbProjectsPage();
    page.request = { type: "projects" };
    document.body.append(page);
    await page.updateComplete;
    await page.querySelector("omb-modal")!.updateComplete;
    await until(
      () =>
        !!page!.querySelector('button[aria-label="Create project"]') ||
        page!.textContent?.includes("Projects"),
    );
    const existing = store.snapshot!.projects.filter((project) => project.space_id === store.space!.id);
    const expectedColor = nextProjectColor(existing);
    expect(expectedColor).not.toBe(
      nextProjectColor([...existing].sort((a, b) => a.name.localeCompare(b.name))),
    );
    [...page.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Create project")!
      .click();
    await page.updateComplete;
    const name =
      page.querySelector<HTMLInputElement>('input[aria-label="Project name"]') ??
      page.querySelector<HTMLInputElement>("input");
    expect(name).not.toBeNull();
    name!.value = "New workspace project";
    name!.dispatchEvent(new Event("input", { bubbles: true }));
    await page.updateComplete;
    [...page.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.textContent?.includes("Create project"))
      .at(-1)!
      .click();
    const created = store.snapshot!.projects.find((project) => project.name === "New workspace project")!;
    expect(created.color).toBe(expectedColor);
    expect(store.context?.projectId).toBeNull();
    expect(page.textContent).toContain("Projects in Travel");
    expect(page.textContent).toContain("Project variables");
  });

  it("saves local whole days and optional minute-precision UTC bounds", async () => {
    store.snapshot = demoSnapshot();
    const save = vi.spyOn(store, "save").mockResolvedValue(false);
    page = new OmbProjectsPage();
    page.request = { type: "projects" };
    document.body.append(page);
    await page.updateComplete;
    await page.querySelector("omb-modal")!.updateComplete;
    [...page.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Create project")!
      .click();
    await page.updateComplete;
    const name = page.querySelector<HTMLInputElement>('[aria-label="Project name"]')!;
    name.value = "Local project";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await page.updateComplete;
    const edit = async (label: string, value: string) => {
      const input = page!.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await page!.updateComplete;
    };
    const saveProject = () =>
      [...page!.querySelectorAll<HTMLButtonElement>("button")]
        .filter((button) => button.textContent?.includes("Create project"))
        .at(-1)!
        .click();
    expect(page.querySelector<HTMLInputElement>('[aria-label="Inclusive capture range start"]')!.type).toBe(
      "date",
    );
    await edit("Inclusive capture range start", "2026-03-08");
    await edit("Inclusive capture range end", "2026-03-08");
    saveProject();
    expect(save).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({
        start_time: new Date(2026, 2, 8).getTime(),
        end_time: new Date(2026, 2, 9).getTime() - 1,
        range_is_exact: true,
        granularity: "day",
      }),
    );
    await page.updateComplete;
    await edit("Project date precision", "minute");
    await edit("Inclusive capture range start", "2026-03-08T10:30");
    await edit("Inclusive capture range end", "2026-03-08T12:45");
    saveProject();
    expect(save).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({
        start_time: new Date(2026, 2, 8, 10, 30).getTime(),
        end_time: new Date(2026, 2, 8, 12, 46).getTime() - 1,
        range_is_exact: true,
        granularity: "minute",
      }),
    );
  });

  it("adds and removes independent ranges without changing the retained range", async () => {
    store.snapshot = demoSnapshot();
    store.snapshot.projects = store.snapshot.projects.filter((project) => project.id === "trip");
    const save = vi.spyOn(store, "save").mockResolvedValue(false);
    page = new OmbProjectsPage();
    page.request = { type: "projects" };
    document.body.append(page);
    await page.updateComplete;
    await page.querySelector("omb-modal")!.updateComplete;
    const name = page.querySelector<HTMLInputElement>('[aria-label="Project name"]')!.value;
    const existing = store.snapshot.projects.find((project) => project.name === name)!;
    const click = async (text: string) => {
      [...page!.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent?.trim() === text)!
        .click();
      await page!.updateComplete;
    };
    await click("Add date range");
    const second = page.querySelector('section[aria-label="Capture range 2"]')!;
    for (const label of ["start", "end"]) {
      const input = second.querySelector<HTMLInputElement>(
        `[aria-label="Inclusive capture range ${label}"]`,
      )!;
      input.value = "2026-11-29";
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await page.updateComplete;
    }
    await click("Save project");
    const added = {
      start_time: new Date(2026, 10, 29).getTime(),
      end_time: new Date(2026, 10, 30).getTime() - 1,
      granularity: "day",
      range_is_exact: true,
    };
    expect(save).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({
        capture_ranges: [...projectRanges(existing), added],
      }),
    );
    page.querySelector<HTMLButtonElement>('[aria-label="Remove capture range 1"]')!.click();
    await page.updateComplete;
    await click("Save project");
    expect(save).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({
        name: existing.name,
        values: existing.values,
        capture_ranges: [added],
      }),
    );
    page.querySelector<HTMLButtonElement>('[aria-label="Remove capture range 1"]')!.click();
    await page.updateComplete;
    await click("Save project");
    expect(save).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({
        capture_ranges: [],
        start_time: null,
        end_time: null,
      }),
    );
  });
});
