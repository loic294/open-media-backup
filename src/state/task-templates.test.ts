import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../api/mock/data";
import { createMockBackend } from "../api/mock/mock-backend";
import type { TaskTemplate } from "../api/types";
import { instantiateTaskTemplate, templateTasks } from "./task-templates";

describe("task templates", () => {
  it("uses live source settings, shares device replacements and preserves original names unless overridden", () => {
    const snapshot = demoSnapshot();
    const first = snapshot.sources[0];
    first.task_name = "Original";
    first.backup_name = "Backup label";
    first.format_folders = ["DCIM/Photos"];
    const second = { ...structuredClone(first), id: "other", position: 99, task_name: "Other" };
    snapshot.sources.push(second);
    const template: TaskTemplate = {
      id: "template",
      name: "Cards",
      kind: "source",
      task_ids: [first.id, second.id],
    };
    snapshot.task_templates = [template];
    first.path_template = "Updated";
    const request = {
      template_id: template.id,
      space_id: snapshot.spaces[1].id,
      device_ids: { [first.device_id]: snapshot.devices[1].id },
      task_names: {},
    };
    const { sources } = instantiateTaskTemplate(snapshot, request);
    expect(sources).toHaveLength(2);
    expect(sources.map((source) => source.device_id)).toEqual([
      snapshot.devices[1].id,
      snapshot.devices[1].id,
    ]);
    expect(sources[0]).toMatchObject({
      path_template: "Updated",
      task_name: "Original",
      backup_name: "Backup label",
      format_folders: ["DCIM/Photos"],
      space_id: request.space_id,
    });
    expect(sources[0].id).not.toBe(first.id);
    expect(sources[0].position).toBeLessThan(sources[1].position);
    sources[0].format_folders!.push("New");
    expect(first.format_folders).toEqual(["DCIM/Photos"]);
    const renamed = instantiateTaskTemplate(snapshot, {
      ...request,
      task_names: { [first.id]: "  Renamed  ", [second.id]: "" },
    });
    expect(renamed.sources.map((source) => source.task_name)).toEqual(["Renamed", ""]);
  });

  it("rejects deleted references and incompatible project selections without inserting partial tasks", async () => {
    const backend = createMockBackend({ seedRunningTransfer: false });
    const snapshot = await backend.getSnapshot();
    const source = snapshot.sources[0];
    const second = {
      ...source,
      id: "second",
      project_scope: { mode: "selected" as const, project_ids: [snapshot.projects[0].id] },
    };
    await backend.saveEntity("source", second);
    await backend.saveEntity("task_template", {
      id: "t",
      name: "Cards",
      kind: "source",
      task_ids: [source.id, second.id],
    });
    const count = (await backend.getSnapshot()).sources.length;
    await expect(
      backend.applyTaskTemplate({
        template_id: "t",
        space_id: snapshot.spaces[1].id,
        device_ids: { [source.device_id]: source.device_id },
        task_names: {},
      }),
    ).rejects.toThrow(/project/i);
    expect((await backend.getSnapshot()).sources).toHaveLength(count);
    await backend.deleteEntity("source", source.id);
    await expect(
      backend.applyTaskTemplate({
        template_id: "t",
        space_id: source.space_id,
        device_ids: {},
        task_names: {},
      }),
    ).rejects.toThrow(/missing/i);
  });

  it("copies destination rules unchanged and requires a choice for each device without copying flows", async () => {
    const backend = createMockBackend({ seedRunningTransfer: false });
    const before = await backend.getSnapshot();
    const tasks = before.destinations.filter((task) => task.kind !== "app").slice(0, 2);
    await backend.saveEntity("task_template", {
      id: "t",
      name: "Disks",
      kind: "destination",
      task_ids: tasks.map((task) => task.id),
    });
    await expect(
      backend.applyTaskTemplate({
        template_id: "t",
        space_id: "travel",
        device_ids: { [tasks[0].device_id]: tasks[0].device_id },
        task_names: {},
      }),
    ).rejects.toThrow(/every template device/);
    await backend.applyTaskTemplate({
      template_id: "t",
      space_id: "travel",
      device_ids: Object.fromEntries(tasks.map((task) => [task.device_id, task.device_id])),
      task_names: {},
    });
    const after = await backend.getSnapshot();
    expect(after.flows).toEqual(before.flows);
    expect(after.destinations.slice(-2).map((task) => task.rules)).toEqual(tasks.map((task) => task.rules));
    expect(after.task_templates![0]).toEqual({
      id: "t",
      name: "Disks",
      kind: "destination",
      task_ids: tasks.map((task) => task.id),
    });
  });

  it("does not permit app tasks in device templates", () => {
    const snapshot = demoSnapshot();
    const app = snapshot.destinations.find((task) => task.kind === "app")!;
    expect(() =>
      templateTasks(snapshot, { id: "t", name: "App", kind: "destination", task_ids: [app.id] }),
    ).toThrow(/device task/);
  });
});
