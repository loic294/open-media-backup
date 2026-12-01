import type { Destination, DestinationStatus, Flow, FlowStatus, Status, TransferJob } from "../api/types";

import { DEFAULT_TRANSFER_SPEED_BPS, liveTransferSpeed } from "../utils/eta";
import { formatBytes, percent, plural } from "../utils/format";

/** Used for ETA estimates before a transfer has measured its real speed. */
export const ASSUMED_SPEED_BPS = DEFAULT_TRANSFER_SPEED_BPS;

export interface ProjectTotals {
  flows: number;
  pending: number;
  errors: number;
  runnable: number;
}

export function projectTotals(
  status: Status | null,
  flows: Flow[],
  destinations: Destination[] = [],
): ProjectTotals {
  const all = status?.flows ?? [];
  if (!destinations.length) {
    return {
      flows: flows.length,
      pending: all.reduce((n, f) => n + f.to_transfer, 0),
      errors: all.reduce((n, f) => n + f.failed, 0),
      runnable: all.filter(isRunnable).reduce((n, f) => n + f.to_transfer + f.failed, 0),
    };
  }
  const appDestinations = new Set(
    destinations.filter((d) => (d.kind ?? "folder") === "app").map((d) => d.id),
  );
  const autoFlowIds = new Set(flows.filter((f) => !appDestinations.has(f.destination_id)).map((f) => f.id));
  const automatic = all.filter((f) => autoFlowIds.has(f.flow_id));
  return {
    flows: flows.length,
    pending: automatic.reduce((n, f) => n + f.to_transfer, 0),
    errors: automatic.reduce((n, f) => n + f.failed, 0),
    runnable: automatic.filter(isRunnable).reduce((n, f) => n + f.to_transfer + f.failed, 0),
  };
}

export function isRunnable(f: FlowStatus): boolean {
  return f.runnable ?? ((f.state === "pending" || f.state === "error") && f.to_transfer + f.failed > 0);
}

export function flowStatus(status: Status | null, flowId: string): FlowStatus | undefined {
  return status?.flows.find((f) => f.flow_id === flowId);
}

export function destinationStatus(status: Status | null, id: string): DestinationStatus | undefined {
  return status?.destinations.find((d) => d.destination_id === id);
}

export function sourceStatus(status: Status | null, id: string) {
  return status?.sources.find((s) => s.source_id === id);
}

export function isActive(job: TransferJob): boolean {
  return (
    job.state === "queued" ||
    job.state === "running" ||
    job.state === "verifying" ||
    job.state === "awaiting_decision" ||
    job.state === "paused"
  );
}

export function wipeProgress(job: TransferJob): {
  label: string;
  percent: number | null;
  details: string;
} | null {
  if (job.kind !== "wipe") return null;
  if (job.state === "queued") return { label: "Wipe queued", percent: null, details: "Waiting to start" };
  const phase = job.wipe_phase ?? (job.state === "verifying" ? "verifying" : null);
  switch (phase) {
    case "preparing":
      return { label: "Preparing wipe", percent: null, details: "Checking device and backup safety" };
    case "verifying":
      return {
        label: "Verifying files before wiping",
        percent:
          job.bytes_total > 0
            ? percent(job.bytes_done, job.bytes_total)
            : job.files_total > 0
              ? percent(job.files_done, job.files_total)
              : null,
        details: [
          `${job.files_done}/${plural(job.files_total, "file")} checked`,
          job.bytes_total > 0 ? `${formatBytes(job.bytes_done)} of ${formatBytes(job.bytes_total)}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    case "deleting":
      return {
        label: "Deleting files",
        percent: job.files_total > 0 ? percent(job.files_done, job.files_total) : null,
        details: `${job.files_done}/${plural(job.files_total, "file")} deleted`,
      };
    case "formatting":
      return {
        label: "Formatting device",
        percent: null,
        details: "Waiting for the system formatter; percentage is unavailable",
      };
    case "finishing":
      return { label: "Finalizing wipe", percent: null, details: "Updating device and backup records" };
    default:
      return { label: "Wiping device", percent: null, details: "Percentage is unavailable for this phase" };
  }
}

export interface TransferTotals {
  active: TransferJob[];
  failedWipes: TransferJob[];
  running: number;
  paused: boolean;
  bytesDone: number;
  bytesTotal: number;
  bytesPerSec: number | null;
  etaSeconds: number | null;
}

export function transferTotals(jobs: TransferJob[]): TransferTotals {
  const active = jobs.filter(isActive);
  const bytesDone = active.reduce((n, j) => n + j.bytes_done, 0);
  const bytesTotal = active.reduce((n, j) => n + j.bytes_total, 0);
  const speed = active.reduce(
    (n, j) => n + (j.state === "running" || j.state === "verifying" ? (liveTransferSpeed(j) ?? 0) : 0),
    0,
  );
  return {
    active,
    failedWipes: jobs.filter((job) => job.kind === "wipe" && job.state === "failed"),
    running: active.filter((j) => j.state === "running" || j.state === "verifying").length,
    paused: active.length > 0 && active.every((j) => j.state === "paused"),
    bytesDone,
    bytesTotal,
    bytesPerSec: speed > 0 ? speed : null,
    etaSeconds: speed > 0 ? (bytesTotal - bytesDone) / speed : null,
  };
}

/** Human label for a flow's failure, e.g. "3 hash mismatches". */
export function failureLabel(failed: number, error: string | null): string {
  if (error?.toLowerCase().includes("hash"))
    return `${failed.toLocaleString("en-US")} hash ${failed === 1 ? "mismatch" : "mismatches"}`;
  return `${failed.toLocaleString("en-US")} ${failed === 1 ? "error" : "errors"}`;
}
