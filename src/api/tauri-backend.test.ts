import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const { jpegBytes } = await import("./tauri-backend");

it("connects a network drive by destination ID only", async () => {
  const { invoke } = await import("@tauri-apps/api/core");
  const { tauriBackend } = await import("./tauri-backend");
  await tauriBackend.connectDestinationNetworkDrive("d2");
  expect(invoke).toHaveBeenCalledWith("connect_destination_network_drive", { destinationId: "d2" });
});

describe("jpegBytes", () => {
  it("accepts every raw IPC payload shape", () => {
    expect([...jpegBytes(new Uint8Array([0xff, 0xd8]).buffer)]).toEqual([0xff, 0xd8]);
    expect([...jpegBytes([0xff, 0xd8, 0xff])]).toEqual([0xff, 0xd8, 0xff]);
    expect([...jpegBytes(new Uint8Array([1, 2]))]).toEqual([1, 2]);
    expect(jpegBytes([]).byteLength).toBe(0);
    expect(jpegBytes(null).byteLength).toBe(0);
  });

  it.each([undefined, true, false])("passes wipe verification preference %s to IPC", async (verify) => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { tauriBackend } = await import("./tauri-backend");
    await tauriBackend.wipe("s1", "quick_format", verify);
    expect(invoke).toHaveBeenLastCalledWith("wipe", {
      sourceId: "s1",
      method: "quick_format",
      verifyBeforeWipe: verify ?? true,
      bypassBackupChecks: false,
    });
  });

  it("passes the backup-check bypass independently of verification", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { tauriBackend } = await import("./tauri-backend");
    await tauriBackend.wipe("s1", "delete_files", true, true);
    expect(invoke).toHaveBeenLastCalledWith("wipe", {
      sourceId: "s1",
      method: "delete_files",
      verifyBeforeWipe: true,
      bypassBackupChecks: true,
    });
  });
});
