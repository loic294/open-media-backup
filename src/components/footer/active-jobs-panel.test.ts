import { afterEach, describe, expect, it } from "vitest";
import { store } from "../../state";
import { OmbActiveJobsPanel } from "./active-jobs-panel";
import type { TransferJob } from "../../api/types";

const failedWipe: TransferJob = {
  id: "wipe", flow_id: "wipe:source", label: "Wipe Crucial X10",
  kind: "wipe", state: "failed", files_done: 0, files_total: 0,
  bytes_done: 0, bytes_total: 0, current_file: null, speed_bps: 0,
  bytes_per_sec: null, eta_secs: null,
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
});
