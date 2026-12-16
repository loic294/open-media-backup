import { afterEach, describe, expect, it, vi } from "vitest";
import { demoSnapshot } from "../../api/mock/data";
import { store } from "../../state";
import { nextProjectColor, PROJECT_COLORS, projectRanges } from "../../state/projects";
import { formatProjectTime, OmbProjectDialog, parseProjectTime } from "./project-dialog";

describe("project dialog prefill", () => {
  const previousSnapshot = store.snapshot;
  let dialog: OmbProjectDialog | undefined;
  afterEach(() => {
    dialog?.remove();
    store.snapshot = previousSnapshot;
    vi.restoreAllMocks();
  });

  const mount = async (projectId: string | null, appendRange = false) => {
    store.snapshot = demoSnapshot();
    dialog = new OmbProjectDialog();
    const bounds = {
      start_time: Date.parse("2026-06-15T18:27:34.567Z"),
      end_time: Date.parse("2026-06-16T19:28:45.678Z"),
    };
    dialog.request = {
      type: "project",
      projectId,
      ...bounds,
      appendRange,
    };
    document.body.append(dialog);
    await dialog.updateComplete;
    await dialog.querySelector("omb-modal")!.updateComplete;
    return dialog;
  };

  it("populates the range for a new project created from selected media", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.75);
    const element = await mount(null);
    const expectedColor = nextProjectColor(
      store.snapshot!.projects.filter((project) => project.space_id === store.space!.id),
      () => 0.75,
    );
    expect(element.querySelector('button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe(
      `Choose project color ${expectedColor.toUpperCase()}`,
    );
    expect(
      element.querySelector<HTMLInputElement>('[aria-label="Inclusive capture range start"]')!.value,
    ).toBe(formatProjectTime(Date.parse("2026-06-15T18:27:34.567Z"), "minute"));
    expect(element.querySelector<HTMLInputElement>('[aria-label="Inclusive capture range end"]')!.value).toBe(
      formatProjectTime(Date.parse("2026-06-16T19:28:45.678Z"), "minute"),
    );
  });

  it("keeps an explicitly selected color across unrelated draft edits", async () => {
    const element = await mount(null);
    const color = PROJECT_COLORS[0];
    element.querySelector<HTMLButtonElement>(`button[aria-label="Choose project color ${color}"]`)!.click();
    await element.updateComplete;
    const name = element.querySelector<HTMLInputElement>('input[placeholder="Trip 2026"]')!;
    name.value = "Selected color";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await element.updateComplete;
    expect(
      element
        .querySelector(`button[aria-label="Choose project color ${color}"]`)
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("does not replace an existing project's range with prefill", async () => {
    const snapshot = demoSnapshot();
    const projectId = snapshot.projects.find((project) => !project.archived)!.id;
    const element = await mount(projectId);
    const project = store.snapshot!.projects.find((p) => p.id === projectId)!;
    expect(element.querySelector('button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe(
      `Choose project color ${project.color}`,
    );
    expect(
      element.querySelector<HTMLInputElement>('[aria-label="Inclusive capture range start"]')!.value,
    ).toBe(formatProjectTime(project.start_time, project.granularity ?? "minute"));
  });

  it("appends a selection to an existing project only in the draft until saved", async () => {
    const projectId = demoSnapshot().projects.find((project) => !project.archived)!.id;
    const save = vi.spyOn(store, "save").mockResolvedValue(false);
    const element = await mount(projectId, true);
    const existing = structuredClone(store.snapshot!.projects.find((project) => project.id === projectId)!);
    expect(element.querySelectorAll('section[aria-label^="Capture range "]')).toHaveLength(2);
    expect(store.snapshot!.projects.find((project) => project.id === projectId)).toEqual(existing);
    [...element.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Save")!
      .click();
    expect(save).toHaveBeenCalledWith(
      "project",
      expect.objectContaining({
        id: existing.id,
        name: existing.name,
        values: existing.values,
        color: existing.color,
        capture_ranges: [
          ...projectRanges(existing),
          {
            start_time: parseProjectTime(
              formatProjectTime(Date.parse("2026-06-15T18:27:34.567Z"), "minute"),
              "minute",
            ),
            end_time: parseProjectTime(
              formatProjectTime(Date.parse("2026-06-16T19:28:45.678Z"), "minute"),
              "minute",
              true,
            ),
            granularity: "minute",
            range_is_exact: true,
          },
        ],
      }),
    );
  });

  it("shows the exact clip selection range and removes it without changing dates until saved", async () => {
    store.snapshot = demoSnapshot();
    const project = store.snapshot.projects.find((item) => !item.archived)!;
    const existing = structuredClone(project);
    const selection = {
      files: [
        { device_id: "card", path: "DCIM/A.MP4", size: 10, capture_time: 0 },
        { device_id: "card", path: "DCIM/C.MP4", size: 10, capture_time: 200 },
      ],
    };
    dialog = new OmbProjectDialog();
    dialog.request = { type: "project", projectId: project.id, clipSelection: selection };
    document.body.append(dialog);
    await dialog.updateComplete;
    await dialog.querySelector("omb-modal")!.updateComplete;
    const section = dialog.querySelector('[aria-label="Clip selection 1"]')!;
    expect(section.textContent).toContain(new Date(0).toLocaleString());
    expect(section.textContent).toContain(new Date(200).toLocaleString());
    expect(section.textContent).toContain("DCIM/A.MP4");
    expect(section.textContent).not.toContain("DCIM/B.MP4");
    const save = vi.spyOn(store, "save").mockResolvedValue(false);
    const saveButton = () =>
      [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Save",
      )!;
    saveButton().click();
    expect(save).toHaveBeenLastCalledWith("project", { ...existing, clip_selections: [selection] });
    dialog.querySelector<HTMLButtonElement>('[aria-label="Remove clip selection 1"]')!.click();
    await dialog.updateComplete;
    await dialog.querySelector("omb-modal")!.updateComplete;
    expect(dialog.querySelector('[aria-label="Clip selection 1"]')).toBeNull();
    saveButton().click();
    expect(save).toHaveBeenLastCalledWith("project", { ...existing, clip_selections: [] });
    expect(project).toEqual(existing);
  });
});

describe("project dialog capture-time inputs", () => {
  it("formats and parses minute and day bounds using the machine timezone", () => {
    const timestamp = new Date(2026, 5, 15, 18, 27).getTime();
    expect(formatProjectTime(timestamp, "minute")).toBe("2026-06-15T18:27");
    expect(parseProjectTime("2026-06-15T18:27", "minute")).toBe(timestamp);
    expect(formatProjectTime(timestamp, "day")).toBe("2026-06-15");
    expect(parseProjectTime("2026-06-15", "day")).toBe(new Date(2026, 5, 15).getTime());
    expect(parseProjectTime("2026-06-15", "day", true)).toBe(new Date(2026, 5, 16).getTime() - 1);
  });

  it("uses the start of the selected local year and supports empty bounds", () => {
    const yearStart = new Date(2026, 0, 1).getTime();
    expect(formatProjectTime(yearStart, "year")).toBe("2026");
    expect(parseProjectTime("2026", "year")).toBe(yearStart);
    expect(parseProjectTime("", "year")).toBeNull();
    expect(() => parseProjectTime("26", "year")).toThrow("Invalid");
  });
});
