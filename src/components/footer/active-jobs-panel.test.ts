import { afterEach, describe, expect, it } from "vitest";
import { store } from "../../state";
import { OmbActiveJobsPanel } from "./active-jobs-panel";
import type { TransferJob } from "../../api/types";

const failedWipe: TransferJob = {
  id: "wipe",
  flow_id: "wipe:source",
  label: "Wipe Crucial X10",
  kind: "wipe",
  state: "failed",
  files_done: 0,
  files_total: 0,
  bytes_done: 0,
  bytes_total: 0,
  current_file: null,
  speed_bps: 0,
  bytes_per_sec: null,
  eta_secs: null,
  errors: ["Some files have no verified identity. Disable file verification explicitly to wipe them."],
};

describe("active jobs panel", () => {
  const previous = store.transfers;
  let element: OmbActiveJobsPanel;

  afterEach(() => {
    element?.remove();
    store.transfers = previous;
  });

  it("shows an empty state in standalone mode", async () => {
    store.transfers = [];
    element = new OmbActiveJobsPanel();
    element.standalone = true;
    document.body.append(element);
    await element.updateComplete;

    expect(element.textContent).toContain("No active jobs");
    expect(element.querySelector('[aria-label="Open Active jobs in a new window"]')).toBeNull();
  });

  it("keeps a failed wipe and its error visible without active-job controls", async () => {
    store.transfers = [failedWipe];
    element = new OmbActiveJobsPanel();
    element.standalone = true;
    document.body.append(element);
    await element.updateComplete;

    expect(element.textContent).toContain("Wipe Crucial X10");
    expect(element.textContent).toContain(failedWipe.errors[0]);
    expect(element.textContent).toContain("Failed");
    expect(element.querySelector('button[title="Pause"]')).toBeNull();
    expect(element.querySelector('button[title="Cancel job"]')).toBeNull();
  });

  it.each([0, 15_142])(
    "shows activity instead of a stuck percentage for an unmeasured wipe (%i files)",
    async (files_total) => {
      store.transfers = [{ ...failedWipe, state: "running", files_total, errors: [] }];
      element = new OmbActiveJobsPanel();
      document.body.append(element);
      await element.updateComplete;

      expect(element.textContent).toContain("Wiping device");
      expect(element.textContent).not.toContain("0%");
      expect(element.textContent?.replace(/\s+/g, " ")).not.toContain("0 B of 0 B");
      expect(element.querySelector(".loading")).not.toBeNull();
      expect(element.querySelector("progress[value]")).toBeNull();
    },
  );

  it("measures deletion by file count rather than the zero-byte budget", async () => {
    store.transfers = [
      {
        ...failedWipe,
        state: "running",
        wipe_phase: "deleting",
        files_done: 1,
        files_total: 2,
        errors: [],
      },
    ];
    element = new OmbActiveJobsPanel();
    document.body.append(element);
    await element.updateComplete;

    expect(element.textContent).toContain("Deleting files · 50%");
    expect(element.textContent).toContain("1/2 files deleted");
    expect(element.querySelector("progress")?.getAttribute("value")).toBe("50");
    expect(element.textContent).not.toContain("B of");
  });

  it("replaces completed verification progress with formatting activity", async () => {
    const wipe: TransferJob = {
      ...failedWipe,
      state: "verifying",
      wipe_phase: "verifying",
      files_done: 1,
      files_total: 2,
      bytes_done: 50,
      bytes_total: 100,
      errors: [],
    };
    store.transfers = [wipe];
    element = new OmbActiveJobsPanel();
    document.body.append(element);
    await element.updateComplete;
    expect(element.textContent).toContain("Verifying files before wiping · 50%");
    expect(element.querySelector("progress")?.getAttribute("value")).toBe("50");

    store.transfers = [
      {
        ...wipe,
        state: "running",
        wipe_phase: "formatting",
        bytes_done: 100,
        files_done: 2,
      },
    ];
    element.requestUpdate();
    await element.updateComplete;
    expect(element.textContent).toContain("Formatting device");
    expect(element.textContent).toContain("percentage is unavailable");
    expect(element.textContent).not.toContain("100%");
    expect(element.textContent).not.toContain("B of");
    expect(element.querySelector("progress")).toBeNull();
    expect(element.querySelector(".loading")).not.toBeNull();
  });
});
