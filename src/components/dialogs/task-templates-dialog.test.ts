import { afterEach, describe, expect, it, vi } from "vitest";
import { demoSnapshot } from "../../api/mock/data";
import { store } from "../../state";
import { OmbTaskTemplatesDialog } from "./task-templates-dialog";

describe("task template modal", () => {
  const previous = store.snapshot;
  let dialog: OmbTaskTemplatesDialog;
  afterEach(() => {
    dialog?.remove();
    store.snapshot = previous;
    vi.restoreAllMocks();
  });
  async function render() {
    await dialog.updateComplete;
    await dialog.querySelector("omb-modal")!.updateComplete;
  }
  function click(text: string) {
    [...dialog.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === text)!
      .click();
  }
  it("creates a reference-only template from multiple tasks", async () => {
    store.snapshot = demoSnapshot();
    const save = vi.spyOn(store.backend, "saveEntity").mockResolvedValue();
    vi.spyOn(store, "reloadSnapshot").mockResolvedValue();
    dialog = new OmbTaskTemplatesDialog();
    dialog.request = { type: "task-templates", kind: "source" };
    document.body.append(dialog);
    await render();
    click("Create new template");
    await render();
    const input = dialog.querySelector<HTMLInputElement>('input[aria-label="Template name"]')!;
    input.value = "Camera kit";
    input.dispatchEvent(new Event("input"));
    const checks = dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    checks[0].click();
    await render();
    checks[1].click();
    await render();
    click("Save template");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(save).toHaveBeenCalledWith("task_template", {
      id: expect.any(String),
      name: "Camera kit",
      kind: "source",
      task_ids: store.snapshot.sources.slice(0, 2).map((task) => task.id),
    });
  });

  it("requires device choices and sends optional task names separately", async () => {
    const snapshot = demoSnapshot();
    const source = snapshot.sources[0];
    snapshot.sources.push({ ...source, id: "shared", task_name: "Shared" });
    snapshot.task_templates = [{ id: "t", name: "Kit", kind: "source", task_ids: [source.id, "shared"] }];
    store.snapshot = snapshot;
    const apply = vi.spyOn(store.backend, "applyTaskTemplate").mockResolvedValue();
    vi.spyOn(store, "reloadSnapshot").mockResolvedValue();
    dialog = new OmbTaskTemplatesDialog();
    dialog.request = { type: "task-templates", kind: "source" };
    document.body.append(dialog);
    await render();
    click("Use template");
    await render();
    expect(dialog.querySelectorAll("select")).toHaveLength(1);
    expect(
      [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Add tasks",
      )!.disabled,
    ).toBe(true);
    const select = dialog.querySelector("select")!;
    select.value = snapshot.devices[1].id;
    select.dispatchEvent(new Event("change"));
    await render();
    dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await render();
    const name = dialog.querySelector<HTMLInputElement>('input[aria-label^="Task name"]')!;
    name.value = "New card";
    name.dispatchEvent(new Event("input"));
    await render();
    click("Add tasks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(apply).toHaveBeenCalledWith({
      template_id: "t",
      space_id: snapshot.settings.active_space_id,
      device_ids: { [source.device_id]: snapshot.devices[1].id },
      task_names: { [source.id]: "New card", shared: "Shared" },
    });
  });

  it("keeps the modal open and reports a failed application", async () => {
    const snapshot = demoSnapshot();
    const source = snapshot.sources[0];
    snapshot.task_templates = [{ id: "t", name: "Kit", kind: "source", task_ids: [source.id] }];
    store.snapshot = snapshot;
    vi.spyOn(store.backend, "applyTaskTemplate").mockRejectedValue(
      new Error("Selected device no longer exists"),
    );
    const toast = vi.spyOn(store, "toast").mockImplementation(() => {});
    dialog = new OmbTaskTemplatesDialog();
    dialog.request = { type: "task-templates", kind: "source" };
    document.body.append(dialog);
    await render();
    click("Use template");
    await render();
    const select = dialog.querySelector("select")!;
    select.value = source.device_id;
    select.dispatchEvent(new Event("change"));
    await render();
    click("Add tasks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await render();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Selected device no longer exists");
    expect(toast).toHaveBeenCalledWith("error", expect.stringContaining("Selected device no longer exists"));
    expect(dialog.querySelector("select")).not.toBeNull();
  });
});
