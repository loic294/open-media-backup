import type { ApplyTaskTemplate, Destination, Snapshot, Source, TaskTemplate } from "../api/types";
import { newId } from "../utils/id";
import { nextPosition, spaceDestinations, spaceSources } from "./selectors";
import { validateProjectConfiguration } from "./projects";

export function templateTasks(snapshot: Snapshot, template: TaskTemplate): (Source | Destination)[] {
  if (!template.name.trim() || !template.task_ids.length)
    throw new Error("A template needs a name and at least one task");
  if (new Set(template.task_ids).size !== template.task_ids.length)
    throw new Error("A template cannot reference the same task twice");
  const tasks = template.kind === "source" ? snapshot.sources : snapshot.destinations;
  return template.task_ids.map((id) => {
    const task = tasks.find((item) => item.id === id);
    if (!task || ("kind" in task && task.kind === "app"))
      throw new Error(`Template task ${id} is missing or is not a device task`);
    return task;
  });
}

/** Mock backend counterpart to the atomic Rust template application. */
export function instantiateTaskTemplate(
  snapshot: Snapshot,
  request: ApplyTaskTemplate,
): { sources: Source[]; destinations: Destination[] } {
  const template = snapshot.task_templates?.find((item) => item.id === request.template_id);
  if (!template) throw new Error("Template no longer exists");
  if (!snapshot.spaces.some((item) => item.id === request.space_id))
    throw new Error("Target space no longer exists");
  const tasks = templateTasks(snapshot, template);
  let position = nextPosition(
    template.kind === "source"
      ? spaceSources(snapshot, request.space_id)
      : spaceDestinations(snapshot, request.space_id),
  );
  const clones = tasks.map((task) => {
    const deviceId = request.device_ids[task.device_id];
    if (!deviceId) throw new Error("Choose a replacement for every template device");
    if (!snapshot.devices.some((device) => device.id === deviceId))
      throw new Error("Selected device no longer exists");
    return {
      ...structuredClone(task),
      id: newId(),
      space_id: request.space_id,
      device_id: deviceId,
      position: position++,
      ...(Object.hasOwn(request.task_names, task.id)
        ? { task_name: request.task_names[task.id].trim() }
        : {}),
    };
  });
  const sources = template.kind === "source" ? (clones as Source[]) : [];
  const destinations = template.kind === "destination" ? (clones as Destination[]) : [];
  validateProjectConfiguration(
    {
      ...snapshot,
      sources: [...snapshot.sources, ...sources],
      destinations: [...snapshot.destinations, ...destinations],
    },
    request.space_id,
  );
  return { sources, destinations };
}
