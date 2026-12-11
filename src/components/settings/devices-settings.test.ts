import { afterEach, describe, expect, it, vi } from "vitest";
import { demoSnapshot } from "../../api/mock/data";
import { store } from "../../state";
import { OmbDevicesSettings } from "./devices-settings";

describe("device settings", () => {
  const previousSnapshot = store.snapshot;
  const previousVolumes = store.volumes;
  let settings: OmbDevicesSettings | undefined;

  afterEach(() => {
    settings?.remove();
    settings = undefined;
    store.snapshot = previousSnapshot;
    store.volumes = previousVolumes;
    vi.restoreAllMocks();
  });

  it("shows Mounted only for live associated volumes and updates when devices unmount", async () => {
    store.snapshot = demoSnapshot();
    const volume = {
      mount_path: "/Volumes/card",
      name: "card",
      volume_uuid: null,
      hw_serial: null,
      total_bytes: null,
      free_bytes: null,
      removable: true,
      device_id: "card1",
      matched_by: "mapping" as const,
    };
    store.volumes = [volume, { ...volume, mount_path: "/Volumes/unregistered", device_id: null }];
    settings = new OmbDevicesSettings();
    document.body.append(settings);
    await settings.updateComplete;

    expect(settings.querySelector('[data-device-id="card1"] .badge')?.textContent).toBe("Mounted");
    expect(
      settings.querySelector('[data-device-id="card1"] .badge')?.classList.contains("badge-success"),
    ).toBe(true);
    expect(settings.querySelectorAll(".badge")).toHaveLength(1);
    expect(settings.querySelector('[data-device-id="ssd"] .badge')).toBeNull();
    expect(settings.querySelector('[data-device-id="hdd"] .badge')).toBeNull();

    store.volumes = [];
    store.dispatchEvent(new Event("change"));
    await settings.updateComplete;
    expect(settings.querySelectorAll(".badge")).toHaveLength(0);

    store.volumes = [{ ...volume, device_id: "ssd" }];
    store.dispatchEvent(new Event("change"));
    await settings.updateComplete;
    expect(settings.querySelector('[data-device-id="ssd"] .badge')?.textContent).toBe("Mounted");
    expect(settings.querySelector('[data-device-id="card1"] .badge')).toBeNull();
  });

  it("defaults mounted-first ordering on and persists changes", async () => {
    const snapshot = demoSnapshot();
    delete snapshot.settings.show_mounted_devices_first;
    store.snapshot = snapshot;
    vi.spyOn(store.backend, "saveSettings").mockResolvedValue();
    settings = new OmbDevicesSettings();
    document.body.append(settings);
    await settings.updateComplete;

    const toggle = settings.querySelector<HTMLInputElement>(
      'input[aria-label="Show mounted devices first"]',
    )!;
    expect(toggle.checked).toBe(true);

    toggle.click();
    await settings.updateComplete;

    expect(store.snapshot?.settings.show_mounted_devices_first).toBe(false);
    expect(store.backend.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ show_mounted_devices_first: false }),
    );
  });
});
