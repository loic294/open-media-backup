import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { Destination, Source, TaskTemplate } from "../../api/types";
import type { DialogRequest } from "../../state/dialogs";
import { templateTasks } from "../../state/task-templates";
import { newId } from "../../utils/id";
import { destinationTaskName, sourceTaskName } from "../../utils/names";
import { DialogBase } from "./dialog-base";

@customElement("omb-task-templates-dialog")
export class OmbTaskTemplatesDialog extends DialogBase<Extract<DialogRequest, { type: "task-templates" }>> {
  @state() private mode: "list" | "create" | "use" = "list";
  @state() private name = "";
  @state() private selectedIds: string[] = [];
  @state() private templateId = "";
  @state() private deviceIds: Record<string, string> = {};
  @state() private taskNames: Record<string, string> = {};
  @state() private rename = false;
  @state() private busy = false;
  @state() private error = "";

  #label(task: Source | Destination) {
    const device = this.store.snapshot?.devices.find((item) => item.id === task.device_id);
    return this.request.kind === "source"
      ? sourceTaskName(task as Source, device)
      : destinationTaskName(task as Destination, device);
  }

  #tasks(template: TaskTemplate): { tasks: (Source | Destination)[]; error: string } {
    try {
      return { tasks: templateTasks(this.store.snapshot!, template), error: "" };
    } catch (error) {
      return { tasks: [], error: String(error) };
    }
  }

  #use(template: TaskTemplate) {
    const { tasks, error } = this.#tasks(template);
    if (error) {
      this.error = error;
      return;
    }
    this.templateId = template.id;
    this.deviceIds = {};
    this.taskNames = Object.fromEntries(tasks.map((task) => [task.id, task.task_name ?? ""]));
    this.rename = false;
    this.error = "";
    this.mode = "use";
  }

  async #run(action: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    try {
      await action();
      await this.store.reloadSnapshot();
    } catch (error) {
      this.error = String(error);
      this.store.toast("error", this.error);
    } finally {
      this.busy = false;
    }
  }

  #create() {
    return this.#run(async () => {
      const template: TaskTemplate = {
        id: newId(),
        name: this.name.trim(),
        kind: this.request.kind,
        task_ids: this.selectedIds,
      };
      await this.store.backend.saveEntity("task_template", template);
      this.mode = "list";
    });
  }

  #apply() {
    return this.#run(async () => {
      const space = this.store.space;
      if (!space) throw new Error("Select a target space");
      await this.store.backend.applyTaskTemplate({
        template_id: this.templateId,
        space_id: space.id,
        device_ids: this.deviceIds,
        task_names: this.rename ? this.taskNames : {},
      });
      this.store.toast("success", "Template tasks added. Connect them manually.");
      this.mode = "list";
    });
  }

  #remove(template: TaskTemplate) {
    this.store.open({
      type: "confirm",
      title: `Delete template "${template.name}"?`,
      message:
        "Only the template is removed. Its original tasks and tasks already created from it stay unchanged.",
      confirmLabel: "Delete template",
      danger: true,
      onConfirm: () =>
        this.#run(async () => {
          await this.store.backend.deleteEntity("task_template", template.id);
        }),
    });
  }

  override render() {
    const snapshot = this.store.snapshot;
    if (!snapshot) return nothing;
    const kind = this.request.kind;
    const templates = (snapshot.task_templates ?? []).filter((item) => item.kind === kind);
    const template = templates.find((item) => item.id === this.templateId);
    const resolved = template ? this.#tasks(template) : { tasks: [], error: "Template no longer exists" };
    const deviceIds = [...new Set(resolved.tasks.map((task) => task.device_id))];
    const availableTasks =
      kind === "source" ? snapshot.sources : snapshot.destinations.filter((task) => task.kind !== "app");
    const invalid =
      this.mode === "create"
        ? !this.name.trim() ||
          !this.selectedIds.length ||
          this.selectedIds.some((id) => !availableTasks.some((task) => task.id === id))
        : !!resolved.error ||
          deviceIds.some((id) => !snapshot.devices.some((device) => device.id === this.deviceIds[id]));
    const body = html`
      <div class="flex flex-col gap-4">
        <p class="text-sm text-base-content/60">
          Templates reference device tasks across all spaces. They use the original tasks' latest settings,
          not saved settings. Connections are not copied.
        </p>
        ${this.error ? html`<p role="alert" class="text-sm text-error">${this.error}</p>` : nothing}
        ${
          this.mode === "list"
            ? html`
                ${
                  templates.length
                    ? templates.map((item) => {
                        const status = this.#tasks(item);
                        return html`<section
                          class="rounded-box border border-base-300 p-3 flex flex-col gap-2"
                        >
                          <div class="flex flex-wrap items-center gap-2">
                            <strong class="mr-auto">${item.name}</strong>
                            <button
                              class="btn btn-sm"
                              ?disabled=${this.busy || !!status.error}
                              @click=${() => this.#use(item)}
                            >
                              Use template
                            </button>
                            <button
                              class="btn btn-ghost btn-sm"
                              ?disabled=${this.busy}
                              @click=${() => this.#remove(item)}
                            >
                              Delete
                            </button>
                          </div>
                          <p class="text-sm text-base-content/60">
                            ${status.error || status.tasks.map((task) => this.#label(task)).join(", ")}
                          </p>
                        </section>`;
                      })
                    : html`<p>No ${kind} templates yet.</p>`
                }
              `
            : this.mode === "create"
              ? html`
                  <label class="flex flex-col gap-2"
                    >Template name
                    <input
                      class="input w-full"
                      aria-label="Template name"
                      .value=${this.name}
                      @input=${(event: Event) => (this.name = (event.target as HTMLInputElement).value)}
                    />
                  </label>
                  <p class="text-sm">Select one or more existing ${kind} tasks.</p>
                  ${availableTasks.map(
                    (task) =>
                      html`<label class="flex items-center gap-3">
                        <input
                          type="checkbox"
                          class="checkbox checkbox-sm"
                          .checked=${this.selectedIds.includes(task.id)}
                          @change=${(event: Event) => {
                            this.selectedIds = (event.target as HTMLInputElement).checked
                              ? [...this.selectedIds, task.id]
                              : this.selectedIds.filter((id) => id !== task.id);
                          }}
                        />
                        <span
                          >${this.#label(task)}
                          <span class="text-sm text-base-content/60"
                            >(${snapshot.spaces.find((space) => space.id === task.space_id)?.name ?? "Missing space"})</span
                          ></span
                        >
                      </label>`,
                  )}
                  ${availableTasks.length ? nothing : html`<p>Add a device ${kind} task first.</p>`}
                `
              : html`
                  <h4 class="font-semibold">${template?.name}</h4>
                  <p class="text-sm">
                    Add tasks to ${this.store.space?.name}. Choose a device for each distinct original device;
                    all its tasks share that choice.
                  </p>
                  ${resolved.error ? html`<p role="alert" class="text-error">${resolved.error}</p>` : nothing}
                  ${deviceIds.map(
                    (id) =>
                      html`<label class="flex flex-col gap-2">
                        <span
                          >Device for
                          ${snapshot.devices.find((device) => device.id === id)?.name ?? "Unassigned device"}
                          <span class="block text-sm text-base-content/60"
                            >${resolved.tasks
                              .filter((task) => task.device_id === id)
                              .map((task) => this.#label(task))
                              .join(", ")}</span
                          >
                        </span>
                        <select
                          class="select w-full"
                          aria-label=${`Device for ${snapshot.devices.find((device) => device.id === id)?.name ?? "Unassigned device"}`}
                          @change=${(event: Event) => (this.deviceIds = { ...this.deviceIds, [id]: (event.target as HTMLSelectElement).value })}
                        >
                          <option value="" ?selected=${!this.deviceIds[id]}>Select a device</option>
                          ${snapshot.devices.map((device) => html`<option value=${device.id} ?selected=${this.deviceIds[id] === device.id}>${device.name}</option>`)}
                        </select>
                      </label>`,
                  )}
                  <label class="flex items-center gap-3">
                    <input
                      type="checkbox"
                      class="checkbox checkbox-sm"
                      .checked=${this.rename}
                      @change=${(event: Event) => (this.rename = (event.target as HTMLInputElement).checked)}
                    />
                    Update task names
                  </label>
                  ${
                    this.rename
                      ? resolved.tasks.map(
                          (task) =>
                            html`<label class="flex flex-col gap-2">
                              Task name for ${this.#label(task)}
                              <input
                                class="input w-full"
                                aria-label=${`Task name for ${this.#label(task)}`}
                                .value=${this.taskNames[task.id] ?? task.task_name ?? ""}
                                placeholder="Leave blank to use the selected device name"
                                @input=${(event: Event) => (this.taskNames = { ...this.taskNames, [task.id]: (event.target as HTMLInputElement).value })}
                              />
                            </label>`,
                        )
                      : nothing
                  }
                  <p class="text-sm text-base-content/60">
                    Other settings stay unchanged, including paths, rules, backup names and project
                    selections. A source referencing projects outside this space cannot be added here.
                  </p>
                `
        }
      </div>
    `;
    const actions = html`
      <button
        class="btn btn-ghost"
        ?disabled=${this.busy}
        @click=${() => (this.mode === "list" ? this.dismiss() : ((this.mode = "list"), (this.error = "")))}
      >
        ${this.mode === "list" ? "Close" : "Back"}
      </button>
      ${
        this.mode === "list"
          ? html`<button
              class="btn btn-primary"
              ?disabled=${this.busy}
              @click=${() => {
                this.mode = "create";
                this.name = "";
                this.selectedIds = [];
                this.error = "";
              }}
            >
              Create new template
            </button>`
          : html`<button
              class="btn btn-primary"
              ?disabled=${this.busy || invalid}
              @click=${() => (this.mode === "create" ? this.#create() : this.#apply())}
            >
              ${this.busy ? "Saving..." : this.mode === "create" ? "Save template" : "Add tasks"}
            </button>`
      }
    `;
    return html`<omb-modal
      .heading=${`${kind === "source" ? "Source" : "Destination"} templates`}
      size="lg"
      .closeable=${!this.busy}
      .body=${body}
      .actions=${actions}
      @close=${this.onClosed}
    ></omb-modal>`;
  }
}
