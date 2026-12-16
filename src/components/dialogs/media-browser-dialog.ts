import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { customElement, state } from "lit/decorators.js";
import type { FileCategory } from "../../api/types";
import type { Project, Snapshot, Source, WorkspaceContext } from "../../api/types";
import type { DialogRequest } from "../../state/dialogs";
import type { AppStore } from "../../state/app-store";
import { selectMedia, type MediaSelection } from "../../state/media-selection";
import { explicitlySelectsClip, matchingProjects, projectsForSpace } from "../../state/projects";
import { deviceById, spaceProjects } from "../../state/selectors";
import { sourceTaskName } from "../../utils/names";
import { debounce } from "../../utils/debounce";
import { openInAppLabel } from "../../utils/preview-apps";
import { DialogBase } from "./dialog-base";
import { closeDropdown } from "../ui/dropdown";
import {
  captureLabel,
  browserClip,
  captureTime,
  captureTimeMs,
  captureRange,
  browserDirectory,
  mergeMedia,
  selectedCaptureRange,
  type BrowserMedia,
} from "./media-browser-data";
import "./media-inspector";
import "../ui/omb-thumbnail";

const PAGE = 60;
const REQUESTS_PER_LOAD = 4;
const CATEGORIES: FileCategory[] = ["to_transfer", "transferred", "ignored", "error"];
const VALID_PROJECT_COLOR = /^#[0-9a-f]{6}$/i;
interface Cursor {
  flowId: string;
  category: FileCategory;
  offset: number;
  done: boolean;
}

interface BrowserCache {
  sourceId: string;
  signature: string;
  paginationSignature: string;
  filter: string;
  items: BrowserMedia[];
  cursors: Cursor[];
  next: number;
}

const browserCaches = new WeakMap<AppStore, Map<string, BrowserCache>>();

function browserSignature(store: AppStore, sourceId: string): string {
  const snapshot = store.snapshot;
  const source = snapshot?.sources.find((item) => item.id === sourceId);
  const flows = snapshot?.flows.filter((flow) => flow.source_id === sourceId) ?? [];
  const destinations =
    snapshot?.destinations.filter((destination) =>
      flows.some((flow) => flow.destination_id === destination.id),
    ) ?? [];
  const deviceIds = new Set([source?.device_id, ...destinations.map((destination) => destination.device_id)]);
  const sourceStatus = store.status?.sources.find((item) => item.source_id === sourceId);
  return JSON.stringify({
    context: store.context,
    space: store.space,
    source,
    flows,
    destinations,
    devices: snapshot?.devices.filter((device) => deviceIds.has(device.id)),
    mappings: snapshot?.mappings.filter(
      (mapping) => deviceIds.has(mapping.device_id) && mapping.computer_id === snapshot.computer.id,
    ),
    mounts: store.volumes
      .filter((volume) => deviceIds.has(volume.device_id ?? undefined))
      .map((volume) => [volume.device_id, volume.mount_path, volume.volume_uuid, volume.hw_serial]),
    sourceStatus: sourceStatus && [
      sourceStatus.available,
      sourceStatus.root_path,
      sourceStatus.file_count,
      sourceStatus.total_bytes,
    ],
  });
}

function paginationSignature(store: AppStore, sourceId: string): string {
  const snapshot = store.snapshot;
  const source = snapshot?.sources.find((item) => item.id === sourceId);
  const flows = snapshot?.flows.filter((flow) => flow.source_id === sourceId) ?? [];
  return JSON.stringify({
    flowStatus: store.status?.flows.filter((status) => flows.some((flow) => flow.id === status.flow_id)),
    projects:
      snapshot && source
        ? projectsForSpace(snapshot, source.space_id).map((project) => [
            project.id,
            project.archived,
            project.global,
            project.start_time ?? null,
            project.end_time ?? null,
            project.granularity ?? "minute",
            project.range_is_exact ?? false,
            project.capture_ranges ?? null,
            project.clip_selections ?? [],
            project.name,
            project.values,
          ])
        : [],
  });
}

function cachesForStore(store: AppStore): Map<string, BrowserCache> {
  let caches = browserCaches.get(store);
  if (!caches) {
    caches = new Map();
    browserCaches.set(store, caches);
    const entries = caches;
    // Invalidate even while the dialog is closed, including an unmount followed by a remount.
    store.addEventListener("change", () => {
      for (const [key, cached] of entries) {
        if (cached.signature !== browserSignature(store, cached.sourceId)) entries.delete(key);
      }
    });
  }
  return caches;
}

function projectColor(project: Project): string {
  return VALID_PROJECT_COLOR.test(project.color ?? "") ? project.color! : "var(--color-primary)";
}

function projectBadgeStyle(project: Project): string {
  const color = projectColor(project);
  let textColor = "var(--color-primary-content)";
  if (VALID_PROJECT_COLOR.test(color)) {
    const channels = [1, 3, 5].map((offset) => {
      const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    textColor = luminance > 0.179 ? "#000000" : "#ffffff";
  }
  return `background-color: ${color}; border-color: ${color}; color: ${textColor}`;
}

function projectsForMedia(snapshot: Snapshot, source: Source, item: BrowserMedia): Project[] {
  const clip = browserClip(source, item.file);
  const matched = matchingProjects(snapshot, source, captureTime(item.file), clip);
  if (
    clip &&
    projectsForSpace(snapshot, source.space_id).some(
      (project) => !project.archived && explicitlySelectsClip(project, clip),
    )
  )
    return matched;
  // Mounted assets use current selections/ranges, not routes cached before a project edit.
  if (item.file.media !== "other" && (item.file.abs_path || captureTime(item.file) !== null)) return matched;
  // Sidecars can inherit multiple capture times; offline files may have only recorded route IDs.
  const matchedIds = new Set(matched.map((project) => project.id));
  const scope = source.project_scope ?? { mode: "all" };
  return projectsForSpace(snapshot, source.space_id).filter(
    (project) =>
      !project.archived &&
      scope.mode !== "none" &&
      (scope.mode === "all" || scope.project_ids.includes(project.id)) &&
      (matchedIds.has(project.id) || item.projectIds.includes(project.id)),
  );
}

function scrollParent(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

@customElement("omb-media-browser-dialog")
export class OmbMediaBrowserDialog extends DialogBase<Extract<DialogRequest, { type: "media-browser" }>> {
  @state() private items: BrowserMedia[] = [];
  @state() private selection: MediaSelection = { selected: new Set(), anchor: null };
  @state() private inspected: string | null = null;
  @state() private loading = false;
  @state() private filter = "";
  @state() private error: string | null = null;
  @state() private selectionError: string | null = null;
  @state() private creatingProject = false;
  @state() private targetProjectId = "";
  @state() private hasMore = false;
  @state() private currentDir = "";
  #cursors: Cursor[] = [];
  #next = 0;
  #seq = 0;
  #context: WorkspaceContext | null = null;
  #sourceSignature = "";
  #observer?: IntersectionObserver;
  #sentinel: Element | null = null;
  #sentinelVisible = false;
  #cache?: BrowserCache;

  override connectedCallback(): void {
    super.connectedCallback();
    this.#context = this.store.context;
    this.#sourceSignature = this.#signature();
    cachesForStore(this.store);
    this.store.addEventListener("change", this.#onStoreChange);
    this.#reset();
  }

  override disconnectedCallback(): void {
    this.#seq++;
    this.#observer?.disconnect();
    this.#observer = undefined;
    this.#sentinel = null;
    this.store.removeEventListener("change", this.#onStoreChange);
    super.disconnectedCallback();
  }

  #signature(): string {
    return browserSignature(this.store, this.request.sourceId);
  }

  #onStoreChange = () => {
    const context = this.store.context;
    const signature = this.#signature();
    if (JSON.stringify(context) !== JSON.stringify(this.#context)) {
      this.#context = context;
      this.#seq++;
      this.#sourceSignature = signature;
      this.#reload();
      return;
    }
    if (signature !== this.#sourceSignature) {
      this.#sourceSignature = signature;
      this.#seq++;
      this.#reload();
    }
  };

  #reset(refresh = false) {
    this.#seq++;
    this.loading = false;
    this.error = null;
    this.items = [];
    this.selection = { selected: new Set(), anchor: null };
    this.inspected = null;
    this.targetProjectId = "";
    this.currentDir = "";
    this.#next = 0;
    const flows = this.store.snapshot?.flows.filter((flow) => flow.source_id === this.request.sourceId) ?? [];
    this.#cursors = CATEGORIES.flatMap((category) =>
      flows.map((flow) => ({ flowId: flow.id, category, offset: 0, done: false })),
    );
    const source = this.store.snapshot?.sources.find((s) => s.id === this.request.sourceId);
    this.hasMore = this.#cursors.length > 0 && !!this.#context && source?.space_id === this.#context.spaceId;
    const caches = cachesForStore(this.store);
    const key = JSON.stringify([this.request.sourceId, this.filter]);
    // Retain the unfiltered listing and only the most recent search per source.
    for (const [otherKey, cached] of caches) {
      if (
        cached.sourceId === this.request.sourceId &&
        (refresh || (cached.filter && cached.filter !== this.filter))
      ) {
        caches.delete(otherKey);
      }
    }
    const signature = this.#signature();
    const cached = caches.get(key);
    const reusable = cached?.signature === signature;
    if (reusable) {
      this.items = cached.items;
      this.#cursors = cached.cursors.map((cursor) => ({ ...cursor }));
      this.#next = cached.next;
      this.hasMore = this.hasMore && this.#cursors.some((cursor) => !cursor.done);
    }
    this.#cache = {
      sourceId: this.request.sourceId,
      signature,
      paginationSignature: reusable
        ? cached.paginationSignature
        : paginationSignature(this.store, this.request.sourceId),
      filter: this.filter,
      items: this.items,
      cursors: this.#cursors,
      next: this.#next,
    };
    caches.set(key, this.#cache);
    if (!reusable || !this.items.length) void this.#load();
  }

  override async updated(changed: Map<PropertyKey, unknown>): Promise<void> {
    super.updated?.(changed);
    await this.modal?.updateComplete;
    if (!this.isConnected) return;
    const sentinel = this.querySelector("[data-scroll-sentinel]");
    if (sentinel !== this.#sentinel) {
      this.#observer?.disconnect();
      this.#observer = undefined;
      this.#sentinel = sentinel;
      this.#sentinelVisible = false;
      if (sentinel && typeof IntersectionObserver !== "undefined") {
        this.#observer = new IntersectionObserver(
          (entries) => {
            this.#sentinelVisible = entries.some((entry) => entry.isIntersecting);
            this.#maybeLoadMore();
          },
          { root: scrollParent(sentinel), rootMargin: "0px 0px 600px 0px" },
        );
        this.#observer.observe(sentinel);
      }
    }
  }

  /** Keeps loading pages while the end of the gallery is on screen. */
  #maybeLoadMore() {
    if (this.#sentinelVisible && this.hasMore && !this.loading && !this.error) void this.#load();
  }

  #reload = debounce(() => this.isConnected && this.#reset(), 200);

  async #load() {
    const context = this.#context;
    if (this.loading || !this.hasMore || !context) return;
    const signature = paginationSignature(this.store, this.request.sourceId);
    if (this.#cache && this.#cache.paginationSignature !== signature) {
      // Routing can move rows between categories. Rewind only when more files are requested,
      // retaining the gallery and deduplicating already loaded assets as pages arrive.
      for (const cursor of this.#cursors) {
        cursor.offset = 0;
        cursor.done = false;
      }
      this.#next = 0;
      this.#cache.paginationSignature = signature;
    }
    const seq = ++this.#seq;
    this.loading = true;
    this.error = null;
    const batch: Cursor[] = [];
    for (let visited = 0; visited < this.#cursors.length && batch.length < REQUESTS_PER_LOAD; visited++) {
      const cursor = this.#cursors[this.#next];
      this.#next = (this.#next + 1) % this.#cursors.length;
      if (!cursor.done) batch.push(cursor);
    }
    if (this.#cache) this.#cache.next = this.#next;
    await Promise.all(
      batch.map(async (cursor) => {
        try {
          const page = await this.store.listWorkspaceFiles({
            context,
            flowId: cursor.flowId,
            category: cursor.category,
            offset: cursor.offset,
            limit: PAGE,
            filter: this.filter || undefined,
          });
          if (seq !== this.#seq) return;
          cursor.offset += page.items.length;
          cursor.done = cursor.offset >= page.total || page.items.length === 0;
          this.items = mergeMedia(this.items, page.items);
          if (this.#cache) this.#cache.items = this.items;
        } catch (error) {
          if (seq !== this.#seq) return;
          this.error = `Could not load media: ${error}`;
          this.store.toast("error", this.error);
        }
      }),
    );
    if (seq !== this.#seq) return;
    this.hasMore = this.#cursors.some((cursor) => !cursor.done);
    this.loading = false;
    // Let the new tiles lay out so the observer can report whether the end is still visible.
    requestAnimationFrame(() => requestAnimationFrame(() => this.#maybeLoadMore()));
  }

  #select(key: string, event: Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">, visibleKeys: string[]) {
    if (this.creatingProject) return;
    this.selectionError = null;
    this.selection = selectMedia(visibleKeys, this.selection, key, {
      extend: event.shiftKey,
      toggle: event.ctrlKey || event.metaKey,
    });
    this.inspected = key;
  }

  #openFolder(path: string) {
    this.currentDir = path;
    this.inspected = null;
  }

  #openParent() {
    const parts = this.currentDir.split("/").filter(Boolean);
    this.#openFolder(parts.slice(0, -1).join("/"));
  }

  async #createProjectFromSelection(onlySelected = false) {
    if (!this.selection.selected.size || this.creatingProject) return;
    const selected = this.items.filter((item) => this.selection.selected.has(item.file.rel_path));
    if (selected.length !== this.selection.selected.size) {
      this.selectionError = "Some selected files are no longer available. Clear the selection and try again.";
      return;
    }

    const targetProjectId = this.targetProjectId;
    const context = JSON.stringify(this.store.context);
    const sourceSignature = this.#signature();
    this.creatingProject = true;
    this.selectionError = null;
    try {
      const times: (number | null)[] = [];
      for (let start = 0; start < selected.length; start += 4) {
        const batch = await Promise.all(
          selected.slice(start, start + 4).map(async ({ file }) => {
            const listedTime = captureTime(file);
            if (listedTime !== null) return listedTime;
            if (!file.abs_path) return null;
            try {
              const metadata = await this.store.backend.getMediaMetadata(file.abs_path);
              return captureTimeMs(metadata.capture_time);
            } catch {
              // Sidecars and unreadable files are skipped; the dated files define the range.
              return null;
            }
          }),
        );
        times.push(...batch);
      }
      const range = captureRange(times);
      if (
        !this.isConnected ||
        JSON.stringify(this.store.context) !== context ||
        this.#signature() !== sourceSignature
      )
        return;
      const snapshot = this.store.snapshot;
      const workspace = this.store.context;
      if (!snapshot || !workspace) return;
      const selectedTimes = new Map(selected.map((item, index) => [item.file.rel_path, times[index]]));
      this.items = this.items.map((item) => {
        const time = selectedTimes.get(item.file.rel_path);
        return time != null && captureTime(item.file) === null
          ? { ...item, file: { ...item.file, capture_time: time } }
          : item;
      });
      if (this.#cache) this.#cache.items = this.items;
      if (!onlySelected && !range) {
        this.selectionError = "None of the selected files have a capture date with a known timezone.";
        return;
      }
      if (
        targetProjectId &&
        !projectsForSpace(snapshot, workspace.spaceId).some(
          (project) => project.id === targetProjectId && !project.archived,
        )
      ) {
        this.selectionError = "The selected project is no longer available. Choose another project.";
        return;
      }
      if (onlySelected) {
        const source = snapshot.sources.find((item) => item.id === this.request.sourceId);
        if (!source) return;
        const files = selected.map((item, index) => {
          const clip = browserClip(source, item.file);
          return clip ? { ...clip, capture_time: times[index] } : undefined;
        });
        if (files.some((file) => !file)) {
          this.selectionError =
            "Selected files are missing their source identity. Refresh media and try again.";
          this.store.toast("error", this.selectionError);
          return;
        }
        this.store.open({
          type: "project",
          projectId: targetProjectId || null,
          clipSelection: { files: files.filter((file) => file !== undefined) },
        });
        return;
      }
      if (!range) return;
      this.store.open({
        type: "project",
        projectId: targetProjectId || null,
        ...(targetProjectId ? { appendRange: true } : {}),
        start_time: range[0],
        end_time: range[1],
      });
    } catch (error) {
      this.selectionError = `Could not read selected files' embedded capture times: ${error}`;
      this.store.toast("error", this.selectionError);
    } finally {
      this.creatingProject = false;
    }
  }

  async #openInApp(file: BrowserMedia["file"]) {
    if (!file.abs_path || !this.store.snapshot) return;
    const label = openInAppLabel(this.store.snapshot.settings, this.store.snapshot.computer.os, file);
    try {
      await this.store.backend.openMedia(file.abs_path);
      this.store.toast("success", `${label}: ${file.name}`);
    } catch (error) {
      this.store.toast("error", `Could not open ${file.name}: ${error}`);
    }
  }

  override render() {
    const snapshot = this.store.snapshot;
    const source = snapshot?.sources.find((item) => item.id === this.request.sourceId);
    if (!snapshot || !source) return nothing;
    const directory = browserDirectory(
      this.items.map((item) => item.file.rel_path),
      this.currentDir,
    );
    const visibleKeys = directory.files;
    const visible = directory.files
      .map((path) => this.items.find((item) => item.file.rel_path === path))
      .filter((item): item is BrowserMedia => item !== undefined);
    const file = this.items.find((item) => item.file.rel_path === this.inspected)?.file;
    const range = selectedCaptureRange(this.items, this.selection.selected);
    const body = html` <div class="flex flex-col gap-4 lg:flex-1 lg:min-h-0">
      <div class="flex flex-wrap items-center gap-3">
        <label class="input input-sm">
          <omb-icon name="search"></omb-icon>
          <input
            aria-label="Filter source media"
            type="search"
            placeholder="Filter files"
            .value=${this.filter}
            @input=${(event: Event) => {
              this.filter = (event.target as HTMLInputElement).value;
              this.#seq++;
              this.currentDir = "";
              this.#reload();
            }}
          />
        </label>
        <span class="text-sm" aria-live="polite"
          >${this.items.length} unique files loaded · ${this.selection.selected.size} selected</span
        >
        <button
          class="btn btn-sm"
          ?disabled=${!this.selection.selected.size || this.creatingProject}
          @click=${() => {
            this.selection = { selected: new Set(), anchor: null };
            this.selectionError = null;
          }}
        >
          Clear selection
        </button>
        <button
          class="btn btn-sm"
          ?disabled=${this.loading || this.creatingProject}
          @click=${() => this.#reset(true)}
        >
          Refresh media
        </button>
      </div>
      <p class="text-xs text-base-content/60">
        Sorted by embedded capture time, displayed in this machine's timezone, then path; unknown dates last.
        Shift-click selects an inclusive range. Ctrl/Cmd-click toggles selection. Focus a tile and press Enter
        or Space to select. Only loaded files are included; scrolling loads more and may insert earlier
        captures.
      </p>
      ${!this.#cursors.length ? html`<p role="status">Connect this source to a destination to browse its files.</p>` : nothing}
      ${this.error ? html`<p role="alert" class="text-error">${this.error}</p>` : nothing}
      <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div class="breadcrumbs max-w-full rounded-box border border-base-300 px-3 py-1 text-sm">
          <ul>
            ${directory.breadcrumbs.map(
              (crumb) =>
                html`<li>
                  <button
                    type="button"
                    class="link-hover ${crumb.path === directory.currentDir ? "font-semibold text-primary" : ""}"
                    @click=${() => this.#openFolder(crumb.path)}
                    aria-current=${crumb.path === directory.currentDir ? "page" : nothing}
                  >
                    ${crumb.label}
                  </button>
                </li>`,
            )}
          </ul>
        </div>
        <button
          type="button"
          class="btn btn-sm sm:shrink-0"
          ?disabled=${!directory.currentDir}
          @click=${() => this.#openParent()}
        >
          ↑ Up
        </button>
      </div>
      <div class="flex flex-col lg:flex-row gap-5 lg:flex-1 lg:min-h-0">
        <section
          class="flex-1 min-w-0 lg:min-h-0 lg:overflow-y-auto lg:pr-2"
          aria-label="Source media gallery"
          aria-busy=${this.loading}
        >
          <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            ${repeat(
              directory.folders,
              (folder) => folder.path,
              (folder) =>
                html`<button
                  type="button"
                  class="card card-border bg-base-100 text-left transition hover:bg-base-200 focus-visible:outline-2 focus-visible:outline-primary"
                  aria-label=${`Open folder ${folder.path}`}
                  title="Open folder"
                  @click=${() => this.#openFolder(folder.path)}
                >
                  <div class="card-body gap-3 p-4">
                    <omb-icon name="folder" class="size-7 text-primary"></omb-icon>
                    <div>
                      <h3 class="card-title text-base">${folder.name}</h3>
                      <p class="text-sm text-base-content/60">${folder.itemCount} items</p>
                    </div>
                  </div>
                </button>`,
            )}
            ${repeat(
              visible,
              (item) => item.file.rel_path,
              (item) => {
                const selected = this.selection.selected.has(item.file.rel_path);
                const projects = projectsForMedia(snapshot, source, item);
                const firstProjectColor = projects[0] && !selected ? projectColor(projects[0]) : null;
                return html` <div class="flex flex-col gap-1 min-w-0">
                  <button
                    type="button"
                    class="rounded-box p-2 text-left ${projects.length ? "border-3" : "border"} border-base-300 focus-visible:outline-2 focus-visible:outline-primary ${selected ? "ring-4 ring-primary ring-offset-2 ring-offset-base-100 bg-primary/10 border-primary" : "hover:bg-base-200"}"
                    style=${firstProjectColor ? `border-color: ${firstProjectColor}` : nothing}
                    aria-label=${`Select ${item.file.rel_path}`}
                    aria-pressed=${selected}
                    title=${
                      item.file.abs_path
                        ? `Double-click to ${openInAppLabel(snapshot.settings, snapshot.computer.os, item.file).replace(/^Open/, "open")}`
                        : "Source file is not available to open"
                    }
                    @click=${(event: MouseEvent) => this.#select(item.file.rel_path, event, visibleKeys)}
                    @dblclick=${() => {
                      this.#select(
                        item.file.rel_path,
                        { shiftKey: false, ctrlKey: false, metaKey: false },
                        visibleKeys,
                      );
                      void this.#openInApp(item.file);
                    }}
                    @keydown=${(event: KeyboardEvent) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        this.#select(item.file.rel_path, event, visibleKeys);
                      }
                    }}
                  >
                    <omb-thumbnail .file=${item.file}></omb-thumbnail>
                    <span class="block text-xs text-base-content/60 mt-1">${captureLabel(item.file)}</span>
                  </button>
                  <div class="flex flex-wrap gap-1">
                    ${projects.map(
                      (project) =>
                        html`<span
                          class="badge badge-sm max-w-full"
                          title=${project.name}
                          style=${projectBadgeStyle(project)}
                        >
                          <span class="truncate">${project.name}</span>
                        </span>`,
                    )}
                  </div>
                </div>`;
              },
            )}
          </div>
          ${
            !directory.folders.length &&
            !visible.length &&
            !this.loading &&
            !this.error &&
            this.#cursors.length &&
            this.#context
              ? html`<p role="status" class="py-6 text-base-content/60">
                  ${this.hasMore ? "Loading more files…" : "No files found."}
                </p>`
              : nothing
          }
          ${this.loading ? html`<p role="status" class="py-4"><span class="loading loading-spinner loading-sm"></span> Loading media…</p>` : nothing}
          ${
            this.hasMore && this.error
              ? html`<button class="btn btn-sm mt-4" ?disabled=${this.loading} @click=${() => this.#load()}>
                  Retry
                </button>`
              : nothing
          }
          ${this.hasMore && !this.error ? html`<div data-scroll-sentinel class="h-px" aria-hidden="true"></div>` : nothing}
        </section>
        <aside
          class="lg:w-72 shrink-0 lg:flex lg:flex-col lg:min-h-0 lg:max-h-full"
          aria-label="Media inspector"
        >
          ${
            file
              ? html` <button
                    class="btn btn-sm mb-3 lg:shrink-0 lg:self-start"
                    ?disabled=${!file.abs_path}
                    @click=${() => void this.#openInApp(file)}
                  >
                    <omb-icon name="external-link"></omb-icon
                    >${openInAppLabel(snapshot.settings, snapshot.computer.os, file)}
                  </button>
                  <omb-media-inspector
                    class="lg:flex lg:flex-col lg:flex-1 lg:min-h-0"
                    .file=${file}
                  ></omb-media-inspector>`
              : html`<p class="text-sm text-base-content/60">
                  Select a file to inspect its embedded metadata.
                </p>`
          }
        </aside>
      </div>
      ${this.creatingProject ? html`<p class="text-sm" role="status"><span class="loading loading-spinner loading-sm"></span> Reading selected files' embedded capture times…</p>` : nothing}
      ${this.selectionError ? html`<p class="text-sm text-warning" role=${this.selectionError.startsWith("Could not") ? "alert" : "status"}>${this.selectionError}</p>` : nothing}
      ${this.selection.selected.size && !range && !this.selectionError && !this.creatingProject ? html`<p class="text-sm text-base-content/60" role="status">Project dates span the earliest and latest capture dates in the selection. Files without a capture date are skipped.</p>` : nothing}
    </div>`;
    const projects = spaceProjects(snapshot, source.space_id).filter((project) => !project.archived);
    const actions = html` <button class="btn btn-ghost" @click=${() => this.dismiss()}>Close</button>
      <select
        class="select select-sm max-w-xs"
        aria-label="Project for selected capture range"
        .value=${this.targetProjectId}
        ?disabled=${this.creatingProject}
        @change=${(event: Event) => (this.targetProjectId = (event.target as HTMLSelectElement).value)}
      >
        <option value="">New project</option>
        ${projects.map((project) => html`<option value=${project.id}>${project.name}</option>`)}
      </select>
      <div class="join">
        <button
          class="btn btn-primary join-item"
          ?disabled=${!this.selection.selected.size || this.creatingProject}
          @click=${() => void this.#createProjectFromSelection()}
        >
          ${this.creatingProject ? "Reading capture times…" : this.targetProjectId ? "Add range to project" : "Create project from selection"}
        </button>
        <details class="dropdown dropdown-top dropdown-end">
          <summary
            class="btn btn-primary join-item border-l border-primary-content/20 ${!this.selection.selected.size || this.creatingProject ? "btn-disabled" : ""}"
            aria-label="Project selection options"
            aria-disabled=${!this.selection.selected.size || this.creatingProject}
            tabindex=${!this.selection.selected.size || this.creatingProject ? -1 : 0}
            @click=${(event: Event) => {
              if (!this.selection.selected.size || this.creatingProject) event.preventDefault();
            }}
          >
            <omb-icon name="chevron-down"></omb-icon>
          </summary>
          <ul
            class="dropdown-content menu z-30 mb-2 w-64 rounded-box bg-base-100 shadow-lg border border-base-300 p-2"
          >
            <li>
              <button
                ?disabled=${!this.selection.selected.size || this.creatingProject}
                @click=${(event: Event) => {
                  closeDropdown(event.currentTarget as Element);
                  void this.#createProjectFromSelection(true);
                }}
              >
                Select only these clips
              </button>
            </li>
          </ul>
        </details>
      </div>`;
    return html`<omb-modal
      size="xl"
      heading="Browse media"
      subheading=${`${sourceTaskName(source, deviceById(snapshot, source.device_id))} · Device: ${deviceById(snapshot, source.device_id)?.name ?? "Unknown device"}`}
      icon="images"
      .body=${body}
      bodyClass="px-6 py-5 flex-1 min-h-0 overflow-y-auto lg:overflow-hidden lg:flex lg:flex-col"
      .actions=${actions}
      @close=${this.onClosed}
    ></omb-modal>`;
  }
}
