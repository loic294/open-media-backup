import { afterEach, describe, expect, it } from "vitest";
import type { TransferJob } from "../../api/types";
import { store } from "../../state";
import { OmbTransferProgress } from "./transfer-progress";

const job: TransferJob = {
  id: "job",
  flow_id: "f",
  label: "Camera to NAS",
  kind: "transfer",
  state: "awaiting_decision",
  files_done: 0,
  files_total: 1,
  bytes_done: 0,
  bytes_total: 100,
  current_file: "a.jpg",
  speed_bps: 100,
  bytes_per_sec: 100,
  eta_secs: 1,
  errors: [],
};

describe("job progress states", () => {
  const previous = store.transfers;
  let element: OmbTransferProgress;
  afterEach(() => {
    element?.remove();
    store.transfers = previous;
  });

  it("labels a blocked worker without displaying stale transfer speed", async () => {
    store.transfers = [job];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;
    expect(element.textContent).toContain("awaiting a decision");
    expect(element.textContent).toContain("Waiting for your decision");
    expect(element.textContent).not.toContain("100 B/s");
    expect(element.querySelector<HTMLButtonElement>('button[title="Pause"]')?.disabled).toBe(true);
    expect(element.querySelector('button[title="Cancel job"]')).not.toBeNull();
  });

  it("distinguishes hash checks from copying jobs", async () => {
    store.transfers = [{ ...job, kind: "check", state: "verifying" }];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;
    expect(element.textContent).toContain("destination check");
    expect(element.textContent).toContain("Checking hashes");
  });

  it("keeps failed wipes accessible after the worker stops", async () => {
    store.transfers = [{ ...job, kind: "wipe", state: "failed", errors: ["Verification required"] }];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;
    expect(element.textContent).toContain("wipe failed");
    expect(element.textContent).toContain("Verification required");
  });

  it("shows background import confirmation with pause and cancel controls", async () => {
    store.transfers = [{ ...job, kind: "app_import", state: "running" }];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;
    expect(element.textContent).toContain("import confirmation");
    expect(element.textContent).toContain("Marking as transferred");
    expect(element.querySelector<HTMLButtonElement>('button[title="Pause"]')?.disabled).toBe(false);
    expect(element.querySelector('button[title="Cancel job"]')).not.toBeNull();
  });

  it("does not present an unmeasured wipe as a zero-byte transfer stuck at 0%", async () => {
    store.transfers = [
      {
        ...job,
        kind: "wipe",
        state: "running",
        bytes_done: 0,
        bytes_total: 0,
        bytes_per_sec: null,
        speed_bps: 0,
        eta_secs: null,
      },
    ];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;

    expect(element.textContent).toContain("Wiping device");
    expect(element.textContent).not.toContain("transfer running");
    expect(element.textContent).not.toContain("0%");
    expect(element.textContent).not.toContain("0 B of 0 B");
    expect(element.querySelector(".loading")).not.toBeNull();
    expect(element.querySelector("progress[value]")).toBeNull();
  });

  it("shows measured deletion progress in the summary as well as Active jobs", async () => {
    store.transfers = [
      {
        ...job,
        kind: "wipe",
        state: "running",
        wipe_phase: "deleting",
        files_done: 1,
        files_total: 4,
        bytes_done: 0,
        bytes_total: 0,
      },
    ];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;

    const summary = element.querySelector('[role="button"]');
    expect(summary?.textContent).toContain("Deleting files");
    expect(summary?.textContent).toContain("1/4 files deleted");
    expect(summary?.querySelector("progress")?.getAttribute("value")).toBe("25");
    expect(summary?.textContent).not.toContain("B/s");
    expect(summary?.textContent).not.toContain("left");
  });

  it("does not claim an overall byte percentage while a concurrent wipe is unmeasured", async () => {
    store.transfers = [
      { ...job, state: "running", bytes_done: 100 },
      { ...job, id: "wipe", kind: "wipe", state: "running", wipe_phase: "formatting", bytes_total: 0 },
    ];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;

    const summary = element.querySelector('[role="button"]');
    expect(summary?.textContent).toContain("2 jobs running");
    expect(summary?.textContent).not.toContain("%");
    expect(summary?.querySelector("progress")).toBeNull();
    expect(summary?.querySelector(".loading")).not.toBeNull();
  });

  it.each(["queued", "paused"] as const)("does not animate a %s wipe", async (state) => {
    store.transfers = [{ ...job, kind: "wipe", wipe_phase: "formatting", state }];
    element = new OmbTransferProgress();
    document.body.append(element);
    await element.updateComplete;

    expect(element.textContent).toContain(state === "queued" ? "Wipe queued" : "Jobs paused");
    expect(element.querySelector(".loading")).toBeNull();
  });
});
