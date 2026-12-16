import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, FilePage, MediaMetadata } from "../../api/types";
import { createMockBackend } from "../../api/mock/mock-backend";
import { store } from "../../state";
import { newFlow, newProject, newSource, newSpace } from "../../state/factories";
import {
  browserDirectory,
  captureLabel,
  captureTimeMs,
  mergeMedia,
  selectedCaptureRange,
} from "./media-browser-data";
import { OmbMediaBrowserDialog } from "./media-browser-dialog";
import { OmbMediaInspector } from "./media-inspector";
import "../workspace/source-card";

function file(path: string, time: number | null = null, projectId?: string): FileEntry {
  return {
    rel_path: path,
    device_path: `DCIM/${path}`,
    abs_path: `/source/${path}`,
    name: path,
    size: 100,
    media: "image",
    capture_time: time,
    project_id: projectId,
    category: "to_transfer",
    target_path: null,
    error: null,
  };
}

function page(items: FileEntry[], total = items.length): FilePage {
  return { items, total, total_bytes: items.length * 100 };
}

const metadata: MediaMetadata = {
  media_type: "image",
  size_bytes: 100,
  capture_time: { local_datetime: "2026-10-01T12:00:00", utc_offset_seconds: null, source: "exif_original" },
  dimensions: { width: 6000, height: 4000 },
  camera: { make: "Camera maker", model: "Camera model", lens_make: null, lens_model: "Lens" },
  exposure: {
    shutter_seconds: 0.01,
    aperture_f_number: 4,
    iso: 100,
    focal_length_mm: 35,
    focal_length_35mm: null,
    compensation_ev: 0,
  },
  orientation: 1,
  video: null,
};

const observers: { callback: IntersectionObserverCallback; targets: Element[] }[] = [];

function stubIntersectionObserver() {
  observers.length = 0;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      #entry: { callback: IntersectionObserverCallback; targets: Element[] };
      constructor(callback: IntersectionObserverCallback) {
        this.#entry = { callback, targets: [] };
        observers.push(this.#entry);
      }
      observe(target: Element) {
        this.#entry.targets.push(target);
      }
      unobserve() {}
      disconnect() {
        this.#entry.targets = [];
      }
    },
  );
}

/** Simulates the end-of-gallery sentinel scrolling into view. */
function scrollToEnd(element: HTMLElement) {
  const sentinel = element.querySelector("[data-scroll-sentinel]")!;
  expect(sentinel).not.toBeNull();
  const observer = observers.find((entry) => entry.targets.includes(sentinel))!;
  observer.callback(
    [{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry],
    {} as IntersectionObserver,
  );
}

async function until(condition: () => boolean) {
  for (let count = 0; count < 100; count++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Component did not settle");
}

describe("source browser data", () => {
  it("derives folders and direct files from recursive relative paths", () => {
    expect(
      browserDirectory(
        [
          "DCIM/100MSDCF/DSC07412.ARW",
          "DCIM/100MSDCF/DSC07413.ARW",
          "DCIM/101MSDCF/C0081.MP4",
          "PRIVATE/CLIP/C0001.MP4",
          "README.TXT",
        ],
        "",
      ),
    ).toEqual({
      currentDir: "",
      breadcrumbs: [{ label: "Card root", path: "" }],
      folders: [
        { name: "DCIM", path: "DCIM", itemCount: 3 },
        { name: "PRIVATE", path: "PRIVATE", itemCount: 1 },
      ],
      files: ["README.TXT"],
    });
    expect(
      browserDirectory(
        ["DCIM/100MSDCF/DSC07412.ARW", "DCIM/100MSDCF/DSC07413.ARW", "DCIM/101MSDCF/C0081.MP4", "README.TXT"],
        "DCIM",
      ),
    ).toEqual({
      currentDir: "DCIM",
      breadcrumbs: [
        { label: "Card root", path: "" },
        { label: "DCIM", path: "DCIM" },
      ],
      folders: [
        { name: "100MSDCF", path: "DCIM/100MSDCF", itemCount: 2 },
        { name: "101MSDCF", path: "DCIM/101MSDCF", itemCount: 1 },
      ],
      files: [],
    });
  });

  it("deduplicates physical paths, retains overlapping route projects, and stably sorts captures with unknowns last", () => {
    const items = mergeMedia(
      [],
      [
        file("unknown", null),
        file("b", 200, "p1"),
        file("a", 200),
        file("first", 0),
        file("b", 200, "p2"),
        file("invalid", NaN),
      ],
    );
    expect(items.map((item) => item.file.rel_path)).toEqual(["first", "a", "b", "invalid", "unknown"]);
    expect(items.find((item) => item.file.rel_path === "b")?.projectIds).toEqual(["p1", "p2"]);
    expect(mergeMedia(items, [file("a", 200)]).map((item) => item.file.rel_path)).toEqual(
      items.map((item) => item.file.rel_path),
    );
  });

  it("uses exact inclusive Unix ms bounds, including epoch zero, and skips absent or invalid capture dates", () => {
    const items = mergeMedia([], [file("a", 0), file("b", 200), file("unknown"), file("invalid", Infinity)]);
    expect(selectedCaptureRange(items, new Set(["a", "b"]))).toEqual([0, 200]);
    expect(selectedCaptureRange(items, new Set(["b"]))).toEqual([200, 200]);
    expect(selectedCaptureRange(items, new Set(["a", "unknown", "invalid"]))).toEqual([0, 0]);
    for (const keys of [[], ["unknown"], ["invalid"], ["unknown", "invalid"], ["a", "missing"]]) {
      expect(selectedCaptureRange(items, new Set(keys))).toBeNull();
    }
    expect(captureLabel(file("unknown"))).toBe("Capture date unavailable");
    expect(captureLabel(file("epoch", 0))).toBe(new Date(0).toLocaleString());
  });

  it("converts embedded local capture times using only a known UTC offset", () => {
    expect(
      captureTimeMs({
        local_datetime: "2026-10-01T12:00:00",
        utc_offset_seconds: 7200,
        source: "exif_original",
      }),
    ).toBe(Date.UTC(2026, 9, 1, 10));
    expect(captureTimeMs({ ...metadata.capture_time!, utc_offset_seconds: null })).toBeNull();
    expect(captureTimeMs(null)).toBeNull();
  });
});

describe("source media browser components", () => {
  beforeEach(async () => {
    store.snapshot = await createMockBackend().getSnapshot();
    const space = newSpace("Media", 0);
    const project = { ...newProject(space, "Trip"), start_time: 0, end_time: 200, color: "#123456" };
    const source = newSource(space.id, "device", 0);
    source.id = "source";
    const flow = newFlow(space.id, source.id, "destination");
    flow.id = "flow";
    store.snapshot.spaces = [space];
    store.snapshot.projects = [project];
    store.snapshot.sources = [source];
    store.snapshot.flows = [flow];
    store.snapshot.settings.active_space_id = space.id;
    store.status = null;
    store.volumes = [];
    store.dialogs = [];
    vi.spyOn(store.backend, "thumbnail").mockResolvedValue(null);
    vi.spyOn(store.backend, "getMediaMetadata").mockResolvedValue(metadata);
    vi.spyOn(store.backend, "openMedia").mockResolvedValue();
    vi.spyOn(store, "toast").mockImplementation(() => {});
  });

  afterEach(() => {
    document.body.replaceChildren();
    store.dialogs = [];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function browser() {
    const element = new OmbMediaBrowserDialog();
    element.request = { type: "media-browser", sourceId: "source" };
    document.body.append(element);
    await until(() => !!element.querySelector('button[aria-label^="Select"]'));
    return element;
  }

  it.each([0, null])(
    "opens an exact selection with capture time %s without including intervening clips",
    async (capture) => {
      vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
        req.category === "to_transfer"
          ? page([file("a", capture), file("b", 100), file("unknown")])
          : page([]),
      );
      const element = await browser();
      const menuAction = () =>
        [...element.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent?.trim() === "Select only these clips",
        )!;
      expect(menuAction().disabled).toBe(true);
      element.querySelector<HTMLButtonElement>('[aria-label="Select a"]')!.click();
      await element.updateComplete;
      await element.querySelector("omb-modal")!.updateComplete;
      element
        .querySelector<HTMLButtonElement>('[aria-label="Select unknown"]')!
        .dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
      const select = element.querySelector<HTMLSelectElement>(
        '[aria-label="Project for selected capture range"]',
      )!;
      select.value = store.snapshot!.projects[0].id;
      select.dispatchEvent(new Event("change"));
      await element.updateComplete;
      await element.querySelector("omb-modal")!.updateComplete;
      menuAction().click();
      await until(() => store.dialogs.some((dialog) => dialog.type === "project"));
      expect(store.dialogs.at(-1)).toEqual({
        type: "project",
        projectId: store.snapshot!.projects[0].id,
        clipSelection: {
          files: [
            expect.objectContaining({ device_id: "device", path: "DCIM/a", capture_time: capture }),
            expect.objectContaining({ device_id: "device", path: "DCIM/unknown", capture_time: null }),
          ],
        },
      });
    },
  );

  it("shows only the explicit owner, including undated clips with stale route badges", async () => {
    const dated = store.snapshot!.projects[0];
    dated.range_is_exact = true;
    const owner = newProject(store.snapshot!.spaces[0], "Exact owner");
    owner.clip_selections = [{ files: [{ device_id: "device", path: "DCIM/unknown", size: 100 }] }];
    store.snapshot!.projects.push(owner);
    vi.spyOn(store.backend, "listWorkspaceFiles").mockResolvedValue(page([file("unknown", null, dated.id)]));
    const element = await browser();
    const badges = [...element.querySelectorAll(".badge")].map((badge) => badge.textContent?.trim());
    expect(badges).toContain("Exact owner");
    expect(badges).not.toContain(dated.name);
    owner.clip_selections = [];
    store.dispatchEvent(new Event("change"));
    await element.updateComplete;
    await element.querySelector("omb-modal")!.updateComplete;
    expect(element.querySelector(".badge")).toBeNull();
  });

  it("opens Browse media from the source card without changing card selection", async () => {
    const element = document.createElement("omb-source-card");
    Object.assign(element, { source: store.snapshot!.sources[0] });
    document.body.append(element);
    await until(() => !!element.querySelector("button"));
    const select = vi.spyOn(store, "select");
    const button = [...element.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Browse media"),
    )!;
    button.click();
    expect(store.dialogs).toEqual([{ type: "media-browser", sourceId: "source" }]);
    expect(select).not.toHaveBeenCalled();
  });

  it("bounds page requests, advances raw offsets despite duplicates, and never requests unrelated source flows", async () => {
    store.snapshot!.flows.push({ ...store.snapshot!.flows[0], id: "unrelated", source_id: "other-source" });
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer" ? page([file("a", 0), file("a", 0)], 3) : page([]),
      );
    stubIntersectionObserver();
    const element = await browser();
    await until(() => list.mock.calls.length === 4 && !element.querySelector(".loading"));
    expect(element.querySelectorAll('button[aria-label^="Select"]')).toHaveLength(1);
    expect(
      list.mock.calls.every(([req]) => req.flowId === "flow" && req.limit === 60 && req.offset === 0),
    ).toBe(true);
    scrollToEnd(element);
    await until(() => list.mock.calls.length === 5 && !element.querySelector(".loading"));
    expect(list.mock.calls[4][0].offset).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list).toHaveBeenCalledTimes(5);
    expect(element.querySelector("[data-scroll-sentinel]")).toBeNull();
  });

  it("lists active project targets in ascending name order without reordering the snapshot", async () => {
    const space = store.snapshot!.spaces[0];
    store.snapshot!.projects = ["Zulu", "Alpha", "Bravo"].map((name) => newProject(space, name));
    vi.spyOn(store.backend, "listWorkspaceFiles").mockResolvedValue(page([file("photo", 0)]));
    const element = await browser();
    const select = element.querySelector<HTMLSelectElement>(
      '[aria-label="Project for selected capture range"]',
    )!;
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "New project",
      "Alpha",
      "Bravo",
      "Zulu",
    ]);
    expect(store.snapshot!.projects.map((project) => project.name)).toEqual(["Zulu", "Alpha", "Bravo"]);
  });

  it("keeps loaded files and raw pagination offsets when reopening Browse media", async () => {
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer"
          ? page(req.offset === 0 ? [file("a", 0), file("a", 0)] : [file("b", 100)], 3)
          : page([]),
      );
    stubIntersectionObserver();
    const first = await browser();
    await until(() => !first.querySelector(".loading"));
    first.querySelector<HTMLButtonElement>('button[aria-label="Select a"]')!.click();
    first.remove();
    const reopened = await browser();
    await until(() => !reopened.querySelector(".loading"));
    expect(list).toHaveBeenCalledTimes(4);
    expect(reopened.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    await until(() =>
      observers.some((entry) => entry.targets.includes(reopened.querySelector("[data-scroll-sentinel]")!)),
    );
    scrollToEnd(reopened);
    await until(() => !!reopened.querySelector('button[aria-label="Select b"]'));
    expect(list).toHaveBeenCalledTimes(5);
    expect(list.mock.calls.at(-1)![0].offset).toBe(2);
    reopened.remove();
    const complete = await browser();
    expect(complete.querySelectorAll('button[aria-label^="Select"]')).toHaveLength(2);
    expect(complete.querySelector("[data-scroll-sentinel]")).toBeNull();
    expect(list).toHaveBeenCalledTimes(5);
  });

  it.each(["source", "mapping", "mount"])(
    "invalidates cached files after a %s change while the browser is closed",
    async (change) => {
      const list = vi
        .spyOn(store.backend, "listWorkspaceFiles")
        .mockImplementation(async (req) =>
          req.category === "to_transfer" ? page([file("old.jpg", 0)]) : page([]),
        );
      const first = await browser();
      await until(() => !first.querySelector(".loading"));
      first.remove();
      if (change === "source") store.snapshot!.sources[0].path_template = "DCIM";
      if (change === "mapping") {
        store.snapshot!.mappings.push({
          id: "changed-mapping",
          device_id: "device",
          computer_id: store.snapshot!.computer.id,
          root_path: "/new-card",
        });
      }
      if (change === "mount") {
        store.volumes = [
          {
            mount_path: "/card",
            name: "Card",
            volume_uuid: "volume",
            hw_serial: null,
            total_bytes: null,
            free_bytes: null,
            removable: true,
            device_id: "device",
            matched_by: null,
          },
        ];
        store.dispatchEvent(new Event("change"));
        store.volumes = [];
      }
      store.dispatchEvent(new Event("change"));
      list.mockImplementation(async (req) =>
        req.category === "to_transfer" ? page([file("new.jpg", 100)]) : page([]),
      );
      const reopened = await browser();
      expect(list).toHaveBeenCalledTimes(8);
      expect(reopened.querySelector('button[aria-label="Select old.jpg"]')).toBeNull();
      expect(reopened.querySelector('button[aria-label="Select new.jpg"]')).not.toBeNull();
    },
  );

  it("keeps the unfiltered cache when searching and refreshes it explicitly on demand", async () => {
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer"
          ? page([file(req.filter ? "filtered.jpg" : "original.jpg", 0)])
          : page([]),
      );
    const first = await browser();
    await until(() => !first.querySelector(".loading"));
    const input = first.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = "filtered";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => !!first.querySelector('button[aria-label="Select filtered.jpg"]'));
    first.remove();
    const reopened = await browser();
    expect(reopened.querySelector('button[aria-label="Select original.jpg"]')).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(8);
    list.mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("refreshed.jpg", 100)]) : page([]),
    );
    [...reopened.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Refresh media")!
      .click();
    await until(() => !!reopened.querySelector('button[aria-label="Select refreshed.jpg"]'));
    expect(reopened.querySelector('button[aria-label="Select original.jpg"]')).toBeNull();
    expect(list).toHaveBeenCalledTimes(12);
  });

  it("invalidates cached files when the source file count changes", async () => {
    store.status = {
      context: store.context!,
      flows: [],
      destinations: [],
      sources: [
        {
          source_id: "source",
          available: true,
          root_path: "/card",
          file_count: 1,
          total_bytes: 100,
          safe_copies: 0,
          required_copies: null,
          wipe_eligible: false,
          blocking_reason: null,
        },
      ],
    };
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer" ? page([file("first.jpg", 0)]) : page([]),
      );
    const first = await browser();
    await until(() => !first.querySelector(".loading"));
    first.remove();
    store.status.sources[0].file_count = 2;
    store.dispatchEvent(new Event("change"));
    list.mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("first.jpg", 0), file("second.jpg", 100)]) : page([]),
    );
    const reopened = await browser();
    expect(reopened.querySelectorAll('button[aria-label^="Select"]')).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(8);
  });

  it("does not eagerly walk every connected flow and surfaces page failures for retry", async () => {
    for (let index = 0; index < 10; index++) {
      store.snapshot!.flows.push({ ...store.snapshot!.flows[0], id: `flow-${index}` });
    }
    stubIntersectionObserver();
    const list = vi.spyOn(store.backend, "listWorkspaceFiles").mockResolvedValue(page([file("a", 0)], 1000));
    const element = await browser();
    await until(() => !element.querySelector(".loading"));
    expect(list).toHaveBeenCalledTimes(4);
    list.mockRejectedValue(new Error("Source disconnected"));
    scrollToEnd(element);
    await until(() => element.textContent?.includes("Source disconnected") ?? false);
    expect(element.querySelector('[role="alert"]')).not.toBeNull();
    expect(store.toast).toHaveBeenCalledWith("error", expect.stringContaining("Source disconnected"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list).toHaveBeenCalledTimes(8);
    expect(element.querySelector("[data-scroll-sentinel]")).toBeNull();
    const retry = [...element.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Retry",
    )!;
    expect(retry.disabled).toBe(false);
    list.mockResolvedValue(page([file("b", 1)], 1000));
    retry.click();
    await until(() => !!element.querySelector('button[aria-label="Select b"]'));
  });

  it("discards outstanding route pages when the search changes", async () => {
    let resolveOld!: (value: FilePage) => void;
    const list = vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) => {
      if (req.category !== "to_transfer") return page([]);
      if (req.filter) return page([file("filtered", 100)]);
      return new Promise((resolve) => (resolveOld = resolve));
    });
    const element = new OmbMediaBrowserDialog();
    element.request = { type: "media-browser", sourceId: "source" };
    document.body.append(element);
    await until(() => list.mock.calls.length === 4 && !!element.querySelector('input[type="search"]'));
    const input = element.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = "filtered";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => element.textContent?.includes("filtered") ?? false);
    resolveOld(page([file("stale", 0)]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(element.querySelector('button[aria-label="Select stale"]')).toBeNull();
    expect(
      list.mock.calls.filter(([req]) => req.filter === "filtered").every(([req]) => req.offset === 0),
    ).toBe(true);
  });

  it("selects inclusive Shift-click ranges, shows project chips, and prefills project creation with capture bounds", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer"
        ? page([file("c", 200), file("a", 0), file("b", 100), file("unknown")])
        : page([]),
    );
    const element = await browser();
    const tiles = [...element.querySelectorAll<HTMLButtonElement>('button[aria-label^="Select"]')];
    tiles[0].click();
    tiles[2].dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }));
    await element.updateComplete;
    expect(element.querySelectorAll('[aria-pressed="true"]')).toHaveLength(3);
    expect(element.querySelector(".badge")?.textContent).toContain("Trip");
    const create = [...element.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Create project from selection"),
    )!;
    expect(create.disabled).toBe(false);
    create.click();
    await until(() => store.dialogs.length > 0);
    expect(store.dialogs.at(-1)).toEqual({
      type: "project",
      projectId: null,
      start_time: 0,
      end_time: 200,
    });
    tiles[3].dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    await element.updateComplete;
    expect(create.disabled).toBe(false);
    expect(element.textContent).toContain("Files without a capture date are skipped");
    await until(() =>
      vi.mocked(store.backend.getMediaMetadata).mock.calls.some(([path]) => path === "/source/unknown"),
    );
    expect(store.backend.getMediaMetadata).toHaveBeenCalledWith("/source/unknown");
  });

  it("refreshes thumbnail project tags when the project list changes", async () => {
    const capture = Date.UTC(2026, 0, 14, 9, 5);
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("new-project.jpg", capture)]) : page([]),
    );
    const element = await browser();
    expect(element.textContent).not.toContain("New shoot");

    store.snapshot = {
      ...store.snapshot!,
      projects: [
        ...store.snapshot!.projects,
        {
          ...newProject(store.snapshot!.spaces[0], "New shoot"),
          start_time: capture,
          end_time: capture,
          color: "#abcdef",
        },
      ],
    };
    store.dispatchEvent(new Event("change"));
    await element.updateComplete;

    expect(element.querySelector(".badge")?.textContent).toContain("New shoot");
  });

  it("uses thicker project-colored thumbnail borders and filled project pills", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("tagged.jpg", 0)]) : page([]),
    );
    const element = await browser();
    const tile = element.querySelector<HTMLButtonElement>('button[aria-label="Select tagged.jpg"]')!;

    expect(tile.getAttribute("style")).toContain("border-color: #123456");
    expect(tile.classList.contains("border-3")).toBe(true);
    const badge = element.querySelector<HTMLElement>(".badge")!;
    expect(badge.style.backgroundColor).toBe("#123456");
    expect(badge.style.borderColor).toBe("#123456");
    expect(badge.style.color).toBe("#ffffff");
    expect(badge.classList.contains("badge-outline")).toBe(false);
  });

  it("shows project tags and append targets from the shared global list", async () => {
    const space = store.snapshot!.spaces[0];
    space.use_global_projects = true;
    store.snapshot!.projects[0] = {
      ...store.snapshot!.projects[0],
      global: true,
      space_id: "other",
    };
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("shared.jpg", 0)]) : page([]),
    );
    const element = await browser();
    expect(element.querySelector(".badge")?.textContent).toContain("Trip");
    const select = element.querySelector<HTMLSelectElement>(
      'select[aria-label="Project for selected capture range"]',
    )!;
    expect([...select.options].map((option) => option.value)).toContain(store.snapshot!.projects[0].id);
    space.use_global_projects = false;
    store.dispatchEvent(new Event("change"));
    await element.updateComplete;
    expect(element.querySelector(".badge")).toBeNull();
    expect([...select.options].map((option) => option.value)).not.toContain(store.snapshot!.projects[0].id);
  });

  it.each([
    ["#abcdef", "#000000"],
    ["#ffff00", "#000000"],
    ["#0000ff", "#ffffff"],
    ["invalid", "var(--color-primary-content)"],
  ])("keeps project pill text readable for %s", async (color, textColor) => {
    store.snapshot!.projects[0].color = color;
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("tagged.jpg", 0), file("untagged.jpg")]) : page([]),
    );
    const element = await browser();
    const badge = element.querySelector<HTMLElement>(".badge")!;
    expect(badge.style.color).toBe(textColor);
    expect(badge.style.backgroundColor).toBe(color === "invalid" ? "var(--color-primary)" : color);
    const untagged = element.querySelector<HTMLButtonElement>('button[aria-label="Select untagged.jpg"]')!;
    expect(untagged.classList.contains("border-3")).toBe(false);
    expect(untagged.getAttribute("style")).toBeNull();
  });

  it("keeps selected thumbnails distinguishable with a primary offset ring", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("selected.jpg", 0)]) : page([]),
    );
    const element = await browser();
    const tile = element.querySelector<HTMLButtonElement>('button[aria-label="Select selected.jpg"]')!;
    tile.click();
    await element.updateComplete;

    expect(tile.className).toContain("ring-4");
    expect(tile.className).toContain("ring-primary");
    expect(tile.className).toContain("ring-offset-2");
    expect(tile.getAttribute("style")).toBeNull();
  });

  it("enables project creation for selected files and reads their embedded capture times on demand", async () => {
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer" ? page([file("a"), file("b")]) : page([]),
      );
    vi.mocked(store.backend.getMediaMetadata).mockImplementation(async (path) => ({
      ...metadata,
      capture_time: {
        local_datetime: path.endsWith("/a") ? "2026-10-01T12:00:00" : "2026-10-02T12:00:00",
        utc_offset_seconds: path.endsWith("/a") ? 7200 : 3600,
        source: "exif_original",
      },
    }));
    const element = await browser();
    const [first, second] = [...element.querySelectorAll<HTMLButtonElement>('button[aria-label^="Select"]')];
    first.click();
    second.dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
    await element.updateComplete;

    const create = [...element.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Create project from selection"),
    )!;
    expect(create.disabled).toBe(false);
    create.click();

    await until(() => store.dialogs.length > 0);
    expect(vi.mocked(store.backend.getMediaMetadata)).toHaveBeenCalledWith("/source/a");
    expect(vi.mocked(store.backend.getMediaMetadata)).toHaveBeenCalledWith("/source/b");
    expect(store.dialogs.at(-1)).toEqual({
      type: "project",
      projectId: null,
      start_time: Date.UTC(2026, 9, 1, 10),
      end_time: Date.UTC(2026, 9, 2, 11),
    });
    const request = store.dialogs.at(-1)!;
    if (request.type !== "project") throw new Error("Expected a project draft");
    store.snapshot!.projects.push({
      ...newProject(store.snapshot!.spaces[0], "From selection"),
      start_time: request.start_time,
      end_time: request.end_time,
      range_is_exact: true,
      color: "#abcdef",
    });
    store.dispatchEvent(new Event("change"));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await element.updateComplete;
    expect(list).toHaveBeenCalledTimes(4);
    for (const path of ["a", "b"]) {
      const tile = element.querySelector(`button[aria-label="Select ${path}"]`)!;
      expect(tile.parentElement?.textContent).toContain("From selection");
    }
  });

  it("offers only active projects in this space and opens a draft append from selected clips", async () => {
    const project = store.snapshot!.projects[0];
    store.snapshot!.projects.push(
      { ...project, id: "archived", name: "Archived", archived: true },
      { ...project, id: "foreign", name: "Foreign", space_id: "other" },
    );
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("clip.mp4", 500)]) : page([]),
    );
    const element = await browser();
    const select = element.querySelector<HTMLSelectElement>(
      '[aria-label="Project for selected capture range"]',
    )!;
    expect([...select.options].map((option) => option.value)).toEqual(["", project.id]);
    select.value = project.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    element.querySelector<HTMLButtonElement>('button[aria-label="Select clip.mp4"]')!.click();
    await element.updateComplete;
    [...element.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Add range to project"))!
      .click();
    await until(() => store.dialogs.length > 0);
    expect(store.dialogs.at(-1)).toEqual({
      type: "project",
      projectId: project.id,
      appendRange: true,
      start_time: 500,
      end_time: 500,
    });
    expect(store.snapshot!.projects[0]).toEqual(project);
  });

  it("updates project colors and ranges without reloading or losing browser state", async () => {
    const capture = Date.UTC(2026, 10, 29);
    const project = store.snapshot!.projects[0];
    const list = vi
      .spyOn(store.backend, "listWorkspaceFiles")
      .mockImplementation(async (req) =>
        req.category === "to_transfer"
          ? page([file("DCIM/added.jpg", capture), file("DCIM/previous.jpg", 0, project.id)])
          : page([]),
      );
    const element = new OmbMediaBrowserDialog();
    element.request = { type: "media-browser", sourceId: "source" };
    document.body.append(element);
    await until(() => !!element.querySelector('button[aria-label="Open folder DCIM"]'));
    element.querySelector<HTMLButtonElement>('button[aria-label="Open folder DCIM"]')!.click();
    await element.updateComplete;
    await until(() => !!element.querySelector('button[aria-label="Select DCIM/added.jpg"]'));
    const selected = element.querySelector<HTMLButtonElement>('button[aria-label="Select DCIM/added.jpg"]')!;
    selected.click();
    await element.updateComplete;
    const gallery = element.querySelector<HTMLElement>('section[aria-label="Source media gallery"]')!;
    gallery.scrollTop = 125;
    const inspector = element.querySelector("omb-media-inspector");
    const target = element.querySelector<HTMLSelectElement>(
      '[aria-label="Project for selected capture range"]',
    )!;
    target.value = project.id;
    target.dispatchEvent(new Event("change", { bubbles: true }));
    store.snapshot = {
      ...store.snapshot!,
      projects: [
        {
          ...project,
          color: "#abcdef",
          capture_ranges: [{ start_time: capture, end_time: capture, range_is_exact: true }],
        },
      ],
    };
    store.dispatchEvent(new Event("change"));
    // A project save also updates route totals, but the physical card listing has not changed.
    store.status = {
      context: store.context!,
      sources: [],
      destinations: [],
      flows: [
        {
          flow_id: "flow",
          state: "pending",
          transferred: 0,
          to_transfer: 1,
          ignored: 1,
          failed: 0,
          bytes_to_transfer: 100,
          error: null,
        },
      ],
    };
    store.dispatchEvent(new Event("change"));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await element.updateComplete;
    expect(list).toHaveBeenCalledTimes(4);
    expect(element.querySelector('button[aria-label="Select DCIM/added.jpg"]')).toBe(selected);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(selected.parentElement?.querySelector<HTMLElement>(".badge")?.style.backgroundColor).toBe(
      "#abcdef",
    );
    expect(
      element.querySelector('button[aria-label="Select DCIM/previous.jpg"]')?.getAttribute("style"),
    ).toBeNull();
    expect(gallery.scrollTop).toBe(125);
    expect(element.querySelector("omb-media-inspector")).toBe(inspector);
    expect(target.value).toBe(project.id);
    element.remove();
    const reopened = new OmbMediaBrowserDialog();
    reopened.request = { type: "media-browser", sourceId: "source" };
    document.body.append(reopened);
    await until(() => !!reopened.querySelector('button[aria-label="Open folder DCIM"]'));
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("rewinds changed route pagination only on the next load, retaining loaded assets", async () => {
    stubIntersectionObserver();
    let rerouted = false;
    const list = vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) => {
      if (req.category === "to_transfer") {
        return rerouted ? page([file("later.jpg", 100)], 1) : page([file("first.jpg", 0)], 2);
      }
      return rerouted && req.category === "ignored" ? page([file("first.jpg", 0)]) : page([]);
    });
    const element = await browser();
    await until(() => !element.querySelector(".loading"));
    const first = element.querySelector<HTMLButtonElement>('button[aria-label="Select first.jpg"]')!;
    first.click();
    store.snapshot!.projects[0] = { ...store.snapshot!.projects[0], start_time: 100, end_time: 200 };
    rerouted = true;
    store.dispatchEvent(new Event("change"));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(list).toHaveBeenCalledTimes(4);
    expect(element.querySelector('button[aria-label="Select first.jpg"]')).toBe(first);
    scrollToEnd(element);
    await until(() => !!element.querySelector('button[aria-label="Select later.jpg"]'));
    expect(list.mock.calls.slice(4).every(([req]) => req.offset === 0)).toBe(true);
    expect(element.querySelectorAll('button[aria-label^="Select"]')).toHaveLength(2);
    expect(first.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the action usable for missing metadata but explains when capture time or timezone is unavailable", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("unknown")]) : page([]),
    );
    const element = await browser();
    element.querySelector<HTMLButtonElement>('button[aria-label="Select unknown"]')!.click();
    await element.updateComplete;
    const create = [...element.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Create project from selection"),
    )!;
    expect(create.disabled).toBe(false);
    create.click();

    await until(
      () => element.textContent?.includes("None of the selected files have a capture date") ?? false,
    );
    expect(store.dialogs).toHaveLength(0);
  });

  it("creates a project from the dated files when other selected files are undated or unreadable", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer"
        ? page([file("late", 500), file("early", 100), file("sidecar.xml"), file("broken")])
        : page([]),
    );
    vi.mocked(store.backend.getMediaMetadata).mockImplementation(async (path) => {
      if (path.endsWith("/broken")) throw new Error("ffprobe failed");
      return { ...metadata, capture_time: null };
    });
    const element = await browser();
    const tiles = [...element.querySelectorAll<HTMLButtonElement>('button[aria-label^="Select"]')];
    tiles[0].click();
    tiles.at(-1)!.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }));
    await element.updateComplete;
    expect(element.querySelectorAll('[aria-pressed="true"]')).toHaveLength(4);
    [...element.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Create project from selection"))!
      .click();

    await until(() => store.dialogs.length > 0);
    expect(store.backend.getMediaMetadata).toHaveBeenCalledWith("/source/broken");
    expect(store.dialogs.at(-1)).toEqual({
      type: "project",
      projectId: null,
      start_time: 100,
      end_time: 500,
    });
  });

  it("ignores stale inspector metadata and explicitly displays unknown offsets", async () => {
    let resolveFirst!: (value: MediaMetadata) => void;
    vi.mocked(store.backend.getMediaMetadata).mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve)),
    );
    const element = new OmbMediaInspector();
    element.file = file("first");
    document.body.append(element);
    await until(() => vi.mocked(store.backend.getMediaMetadata).mock.calls.length === 1);
    element.file = file("second");
    await until(() => element.textContent?.includes("Camera maker") ?? false);
    resolveFirst({ ...metadata, camera: { ...metadata.camera, make: "Stale camera" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(element.textContent).toContain("Unknown offset; not eligible");
    expect(element.textContent).not.toContain("Stale camera");
    expect(element.textContent).toContain("Capture date unavailable");
  });

  it("shows a media thumbnail above embedded metadata in the inspector", async () => {
    vi.mocked(store.backend.thumbnail).mockResolvedValue("blob:thumbnail");
    const element = new OmbMediaInspector();
    element.file = file("photo");
    document.body.append(element);
    await until(() => !!element.querySelector('section[aria-label="Selected media preview"] img'));
    const preview = element.querySelector('section[aria-label="Selected media preview"]')!;
    const metadata = [...element.querySelectorAll("h4")].find((heading) =>
      heading.textContent?.includes("Embedded metadata"),
    )!;
    expect(preview.compareDocumentPosition(metadata) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("pins the media browser inspector while the gallery scrolls independently on large screens", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("photo", 0)]) : page([]),
    );
    const element = await browser();
    element.querySelector<HTMLButtonElement>('button[aria-label="Select photo"]')!.click();
    await element.updateComplete;

    const modal = element.querySelector("omb-modal")!;
    expect(modal.getAttribute("bodyClass")).toContain("lg:overflow-hidden");
    expect(element.querySelector('section[aria-label="Source media gallery"]')?.className).toContain(
      "lg:overflow-y-auto",
    );
    expect(element.querySelector('aside[aria-label="Media inspector"]')?.className).toContain("lg:flex-col");
    expect(element.querySelector("omb-media-inspector")?.className).toContain("lg:flex-1");
  });

  it("keeps inspector metadata in its own scrollable pane below the fixed preview", async () => {
    const element = new OmbMediaInspector();
    element.file = file("photo");
    document.body.append(element);
    await until(() => element.textContent?.includes("Camera maker") ?? false);

    expect(element.querySelector('section[aria-label="Selected media preview"]')?.className).toContain(
      "lg:shrink-0",
    );
    const metadataCard = [...element.querySelectorAll("section")].find((section) =>
      section.textContent?.includes("Embedded metadata"),
    )!;
    expect(metadataCard.className).toContain("lg:flex-1");
    expect(metadataCard.className).toContain("lg:overflow-y-auto");
  });

  it("shows system-specific open labels and opens the inspected file in the configured app", async () => {
    store.snapshot!.settings.preview_apps = { photos: "/Applications/Pixelmator Pro.app", videos: null };
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("photo", 0)]) : page([]),
    );
    const openMedia = vi.mocked(store.backend.openMedia);
    const element = await browser();
    element.querySelector<HTMLButtonElement>('button[aria-label="Select photo"]')!.click();
    await element.updateComplete;

    const openButton = [...element.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Open in Pixelmator Pro"),
    )!;
    expect(openButton).toBeTruthy();
    openButton.click();
    await until(() => openMedia.mock.calls.length === 1);
    expect(openMedia).toHaveBeenCalledWith("/source/photo");
  });

  it("double-clicks thumbnails to open files while leaving the tile selected", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer" ? page([file("photo", 0)]) : page([]),
    );
    const openMedia = vi.mocked(store.backend.openMedia);
    const element = await browser();
    const tile = element.querySelector<HTMLButtonElement>('button[aria-label="Select photo"]')!;
    expect(tile.title).toBe("Double-click to open in Preview");
    tile.dispatchEvent(new MouseEvent("dblclick", { ctrlKey: true, bubbles: true }));
    await until(() => openMedia.mock.calls.length === 1);
    await element.updateComplete;
    expect(openMedia).toHaveBeenCalledWith("/source/photo");
    expect(tile.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows folders before thumbnails and navigates with breadcrumbs and Up", async () => {
    vi.spyOn(store.backend, "listWorkspaceFiles").mockImplementation(async (req) =>
      req.category === "to_transfer"
        ? page([
            file("DCIM/100MSDCF/DSC07412.ARW", 0),
            file("DCIM/101MSDCF/C0081.MP4", 100),
            file("ROOT.JPG", 200),
          ])
        : page([]),
    );
    const element = await browser();
    const rootFolder = element.querySelector<HTMLButtonElement>('button[aria-label="Open folder DCIM"]')!;
    const rootFile = element.querySelector<HTMLButtonElement>('button[aria-label="Select ROOT.JPG"]')!;
    expect(rootFolder).toBeTruthy();
    expect(rootFolder.compareDocumentPosition(rootFile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    rootFolder.click();
    await element.updateComplete;
    expect(element.querySelector('button[aria-label="Select ROOT.JPG"]')).toBeNull();
    expect(element.querySelector('button[aria-label="Open folder DCIM/100MSDCF"]')).toBeTruthy();
    expect(element.textContent).toContain("Card root");
    expect(element.textContent).toContain("DCIM");

    element.querySelector<HTMLButtonElement>('button[aria-label="Open folder DCIM/100MSDCF"]')!.click();
    await element.updateComplete;
    expect(element.querySelector('button[aria-label="Select DCIM/100MSDCF/DSC07412.ARW"]')).toBeTruthy();

    [...element.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Up"))!
      .click();
    await element.updateComplete;
    expect(element.querySelector('button[aria-label="Open folder DCIM/101MSDCF"]')).toBeTruthy();

    [...element.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Card root")!
      .click();
    await element.updateComplete;
    expect(element.querySelector('button[aria-label="Select ROOT.JPG"]')).toBeTruthy();
  });
});
