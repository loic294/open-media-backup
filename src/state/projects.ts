import type {
  Destination,
  Project,
  ProjectCaptureRange,
  ProjectClip,
  ProjectGranularity,
  Snapshot,
  Source,
  Space,
} from "../api/types";
import { templateVars } from "../utils/template";

export function projectBelongsToSpace(project: Project, space: Space): boolean {
  return space.use_global_projects
    ? project.global === true
    : !project.global && project.space_id === space.id;
}

/** Keeps snapshot insertion order for palette recency and routing. */
export function projectsForSpace(snapshot: Snapshot, spaceId: string): Project[] {
  const space = snapshot.spaces.find((item) => item.id === spaceId);
  return space ? snapshot.projects.filter((project) => projectBelongsToSpace(project, space)) : [];
}

export function applySpaceProjectMode(snapshot: Snapshot, space: Space): string[] {
  const previous = snapshot.spaces.find((item) => item.id === space.id);
  const clearedSources: string[] = [];
  if (space.use_global_projects && !previous?.use_global_projects) {
    for (const project of snapshot.projects) {
      if (project.space_id === space.id && !project.global) project.global = true;
    }
  } else if (previous?.use_global_projects && !space.use_global_projects) {
    for (const source of snapshot.sources) {
      if (source.space_id === space.id && source.project_scope?.mode === "selected") {
        source.project_scope = { mode: "none" };
        clearedSources.push(source.id);
      }
    }
  }
  return clearedSources;
}

export const PROJECT_COLORS = [
  "#A78BFA",
  "#38BDF8",
  "#2DD4BF",
  "#34D399",
  "#A3E635",
  "#FBBF24",
  "#FB923C",
  "#F472B6",
  "#C084FC",
  "#818CF8",
  "#60A5FA",
  "#22D3EE",
  "#4ADE80",
  "#FACC15",
  "#F97316",
  "#E879F9",
] as const;

function colorForHue(hue: number): string {
  const chroma = 0.72;
  const h = hue / 60;
  const x = chroma * (1 - Math.abs((h % 2) - 1));
  const [r, g, b] =
    h < 1
      ? [chroma, x, 0]
      : h < 2
        ? [x, chroma, 0]
        : h < 3
          ? [0, chroma, x]
          : h < 4
            ? [0, x, chroma]
            : h < 5
              ? [x, 0, chroma]
              : [chroma, 0, x];
  const m = 0.58 - chroma / 2;
  return `#${[r, g, b]
    .map((channel) =>
      Math.round((channel + m) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Uses the snapshot tail (new projects are appended), never the sorted display order. */
export function nextProjectColor(
  projects: readonly Project[],
  random: () => number = Math.random,
  palette: readonly string[] = PROJECT_COLORS,
): string {
  const used = new Set(
    projects
      .slice(-3)
      .map((project) => project.color?.toLowerCase())
      .filter(Boolean),
  );
  const available = [
    ...new Set(palette.filter((color) => /^#[0-9a-f]{6}$/i.test(color)).map((color) => color.toLowerCase())),
  ].filter((color) => !used.has(color));
  if (available.length) {
    const value = random();
    const index = Number.isFinite(value)
      ? Math.floor(Math.max(0, Math.min(value, 1 - Number.EPSILON)) * available.length)
      : 0;
    return available[index];
  }
  // At most three recent colors are excluded, so the first four distinct hues suffice.
  for (let step = 0; ; step++) {
    const color = colorForHue((step * 137.508) % 360);
    if (!used.has(color.toLowerCase())) return color;
  }
}

/** UTC capture-time buckets mirror domain/project.rs. */
export function captureBucket(time: number, granularity: ProjectGranularity = "minute"): number {
  const date = new Date(time);
  if (granularity === "year") {
    date.setUTCMonth(0, 1);
    date.setUTCHours(0, 0, 0, 0);
  } else if (granularity === "day") {
    date.setUTCHours(0, 0, 0, 0);
  } else {
    date.setUTCSeconds(0, 0);
  }
  return date.getTime();
}

export function projectRanges(project: Project): ProjectCaptureRange[] {
  return (
    project.capture_ranges ??
    (project.start_time == null && project.end_time == null
      ? []
      : [
          {
            start_time: project.start_time,
            end_time: project.end_time,
            granularity: project.granularity,
            range_is_exact: project.range_is_exact,
          },
        ])
  );
}

export function withProjectRanges(project: Project, ranges: ProjectCaptureRange[]): Project {
  return {
    ...project,
    start_time: null,
    end_time: null,
    ...ranges[0],
    capture_ranges: ranges,
  };
}

export function projectRange(project: ProjectCaptureRange): [number, number] | null {
  const { start_time: start, end_time: end } = project;
  if (start == null && end == null) return null;
  if (start == null || end == null) throw new Error("Project start and end times must both be set");
  const range: [number, number] = [
    project.range_is_exact ? start : captureBucket(start, project.granularity),
    project.range_is_exact ? end : captureBucket(end, project.granularity),
  ];
  if (!Number.isFinite(range[0]) || !Number.isFinite(range[1]))
    throw new Error("Invalid project capture time");
  if (range[0] > range[1]) throw new Error("Project start time must not be after end time");
  return range;
}

function rangeMatchesCaptureTime(project: ProjectCaptureRange, time: number | null | undefined): boolean {
  if (time == null) return false;
  const range = projectRange(project);
  const bucket = project.range_is_exact ? time : captureBucket(time, project.granularity);
  return range !== null && range[0] <= bucket && bucket <= range[1];
}

export function matchesCaptureTime(project: Project, time: number | null | undefined): boolean {
  return projectRanges(project).some((range) => rangeMatchesCaptureTime(range, time));
}

export function sameProjectClip(selected: ProjectClip, file: ProjectClip): boolean {
  if (selected.file_id && file.file_id) return selected.file_id === file.file_id;
  return (
    selected.device_id === file.device_id &&
    selected.path === file.path &&
    selected.size === file.size &&
    (selected.modified_ms == null || selected.modified_ms === file.modified_ms)
  );
}

export function explicitlySelectsClip(project: Project, file: ProjectClip): boolean {
  return (project.clip_selections ?? []).some((selection) =>
    selection.files.some((selected) => sameProjectClip(selected, file)),
  );
}

/** Saving an explicit selection moves those clips out of other projects' selections. */
export function reassignProjectClips(projects: Project[], owner: Project): Project[] {
  const files = (owner.clip_selections ?? []).flatMap((selection) => selection.files);
  return projects.map((project) => {
    if (
      project.id === owner.id ||
      !!project.global !== !!owner.global ||
      (!owner.global && project.space_id !== owner.space_id) ||
      !project.clip_selections?.length
    )
      return project;
    return {
      ...project,
      clip_selections: project.clip_selections
        .map((selection) => ({
          ...selection,
          files: selection.files.filter((file) => !files.some((selected) => sameProjectClip(selected, file))),
        }))
        .filter((selection) => selection.files.length),
    };
  });
}

export function validateProjectRanges(projects: Project[], allowOverlap = true): void {
  for (const project of projects) {
    for (const selection of project.clip_selections ?? []) {
      if (!selection.files.length) throw new Error("A clip selection must contain files");
      for (const file of selection.files) {
        if (
          !file.device_id ||
          !file.path ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          file.path.startsWith("/") ||
          file.path.includes("\\") ||
          file.path.split("/").some((part) => !part || part === "." || part === "..")
        )
          throw new Error("Invalid selected clip identity");
        if (file.capture_time != null && !Number.isFinite(new Date(file.capture_time).getTime()))
          throw new Error("Invalid selected clip capture time");
      }
    }
  }
  const ranges = projects.map((project) =>
    projectRanges(project).map((range) => ({ range, bounds: projectRange(range) })),
  );
  if (allowOverlap) return;
  const active = projects
    .map((project, index) => ({ project, range: ranges[index] }))
    .filter(({ project }) => !project.archived);
  for (let i = 0; i < active.length; i++) {
    const { project, range: ownRanges } = active[i];
    for (let j = i + 1; j < active.length; j++) {
      for (const own of ownRanges) {
        if (!own.bounds) continue;
        for (const other of active[j].range) {
          if (!other.bounds) continue;
          if (
            rangeMatchesCaptureTime(own.range, other.bounds[0]) ||
            rangeMatchesCaptureTime(own.range, other.bounds[1]) ||
            rangeMatchesCaptureTime(other.range, own.bounds[0]) ||
            rangeMatchesCaptureTime(other.range, own.bounds[1])
          ) {
            throw new Error(`Project ranges overlap: ${project.name} and ${active[j].project.name}`);
          }
        }
      }
    }
  }
}

export function matchingProjects(
  snapshot: Snapshot,
  source: Source,
  captureTime: number | null | undefined,
  file?: ProjectClip,
): Project[] {
  const scope = source.project_scope ?? { mode: "all" };
  if (scope.mode === "none") return [];
  const projects = projectsForSpace(snapshot, source.space_id).filter((project) => !project.archived);
  const owners = file ? projects.filter((project) => explicitlySelectsClip(project, file)) : [];
  return (owners.length ? owners : projects).filter(
    (project) =>
      !project.archived &&
      (scope.mode === "all" || scope.project_ids.includes(project.id)) &&
      (owners.length > 0 || matchesCaptureTime(project, captureTime)),
  );
}

export function usesProjectVariables(
  template: string,
  space: Space,
  projects: Project[],
  marker = false,
): boolean {
  const names = new Set([
    "project",
    "project_name",
    ...space.variables.map((v) => v.name),
    ...projects.flatMap((p) => Object.keys(p.values)),
  ]);
  return templateVars(template).some((name) => !(marker && name === "backup_folder") && names.has(name));
}

export function validateSourceDestination(
  source: Source,
  destination: Destination,
  space: Space,
  projects: Project[],
): void {
  if ((destination.kind ?? "folder") === "app") return;
  if (
    source.project_scope?.mode === "none" &&
    usesProjectVariables(destination.path_template, space, projects, destination.use_backup_marker)
  ) {
    throw new Error("Source project scope is none; destination path cannot use project variables");
  }
}

export function validateProjectConfiguration(
  snapshot: Snapshot,
  spaceId: string,
  clearedSources: readonly string[] = [],
): void {
  const space = snapshot.spaces.find((s) => s.id === spaceId);
  if (!space) throw new Error("Space not found");
  const projects = projectsForSpace(snapshot, spaceId);
  validateProjectRanges(projects, space.allow_project_overlap ?? true);
  for (const source of snapshot.sources.filter((s) => s.space_id === spaceId)) {
    if (
      source.project_scope?.mode === "selected" &&
      source.project_scope.project_ids.some((id) => !projects.some((p) => p.id === id))
    ) {
      throw new Error("Source references a project outside its space or a missing project");
    }
  }
  for (const flow of snapshot.flows.filter((f) => f.space_id === spaceId)) {
    if (clearedSources.includes(flow.source_id)) continue;
    const source = snapshot.sources.find((s) => s.id === flow.source_id);
    const destination = snapshot.destinations.find((d) => d.id === flow.destination_id);
    if (source && destination) validateSourceDestination(source, destination, space, projects);
  }
}
