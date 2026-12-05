import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { Source } from "../../api/types";
import type { DialogRequest } from "../../state/dialogs";
import { newSource } from "../../state/factories";
import { projectsForSpace } from "../../state/projects";
import { deviceById, mappingFor, nextPosition, spaceSources } from "../../state/selectors";
import { previewVars } from "../../utils/template";
import { sourceBackupName, sourceTaskName } from "../../utils/names";
import { formatFolderError, parseFormatFolders } from "../../utils/format-folders";
import { DialogBase } from "./dialog-base";
import "../form/device-field";
import "../form/template-input";

@customElement("omb-source-dialog")
export class OmbSourceDialog extends DialogBase<Extract<DialogRequest, { type: "source-settings" }>> {
  @state() private draft!: Source;
  @state() private folderText = "";

  override connectedCallback(): void {
    super.connectedCallback();
    const { snapshot, space } = this.store;
    const existing = snapshot?.sources.find((s) => s.id === this.request.sourceId);
    this.draft = existing
      ? structuredClone(existing)
      : newSource(space!.id, "", nextPosition(spaceSources(snapshot!, space!.id)));
    this.folderText = (this.draft.format_folders ?? []).join("\n");
  }

  get #isNew() {
    return !this.request.sourceId;
  }

  async #save() {
    const format_folders = parseFormatFolders(this.folderText);
    const error = formatFolderError(format_folders);
    if (error) {
      this.store.toast("error", error);
      return;
    }
    const previous = this.store.snapshot;
    await this.store.save("source", {
      ...this.draft,
      task_name: this.draft.task_name?.trim() ?? "",
      backup_name: this.draft.backup_name?.trim() ?? "",
      format_folders,
    });
    if (this.store.snapshot === previous) return;
    this.dismiss();
  }

  #delete() {
    const name = sourceTaskName(this.draft, deviceById(this.store.snapshot!, this.draft.device_id));
    this.store.open({
      type: "confirm",
      title: `Remove ${name}?`,
      message: "Its connections are removed too. Files and the backup history stay untouched.",
      confirmLabel: "Remove source",
      danger: true,
      onConfirm: async () => {
        await this.store.remove("source", this.draft.id);
        this.dismiss();
      },
    });
  }

  override render() {
    const { snapshot, space } = this.store;
    if (!snapshot || !space) return nothing;
    const d = this.draft;
    const device = deviceById(snapshot, d.device_id);
    const folderError = formatFolderError(parseFormatFolders(this.folderText));
    const set = (patch: Partial<Source>) => (this.draft = { ...d, ...patch });
    const projects = projectsForSpace(snapshot, space.id).filter((p) => !p.archived);
    const scope = d.project_scope ?? { mode: "all" as const };
    const project =
      scope.mode === "selected"
        ? (projects.find((item) => scope.project_ids.includes(item.id)) ?? projects[0])
        : projects[0];
    const setScopeMode = (mode: "all" | "selected" | "none") => {
      if (mode === "selected") {
        const projectIds = scope.mode === "selected" ? scope.project_ids : [];
        set({ project_scope: { mode, project_ids: projectIds } });
      } else {
        set({ project_scope: { mode } });
      }
    };
    const body = html`
      <div class="flex flex-col gap-4">
        <fieldset class="fieldset">
          <legend class="fieldset-legend">Source task name</legend>
          <input
            aria-label="Source task name"
            class="input w-full"
            .value=${d.task_name ?? ""}
            placeholder=${device?.name ?? "Uses the device name"}
            @input=${(e: Event) => set({ task_name: (e.target as HTMLInputElement).value })}
          />
          <p class="label whitespace-normal">
            Only labels this card and its transfers. Leave blank to use the device name.
          </p>
        </fieldset>
        <section>
          <h4 class="font-medium mb-2">Device</h4>
          <omb-device-field
            .deviceId=${d.device_id || null}
            .mountPath=${this.request.mountPath ?? ""}
            defaultRole="original"
            @device-change=${(e: CustomEvent<string>) => set({ device_id: e.detail })}
          ></omb-device-field>
        </section>
        ${
          device
            ? html`
                <fieldset class="fieldset">
                  <legend class="fieldset-legend">Device name for backup</legend>
                  <input
                    aria-label="Device name for backup"
                    class="input w-full"
                    .value=${d.backup_name ?? ""}
                    placeholder=${device.name}
                    @input=${(e: Event) => set({ backup_name: (e.target as HTMLInputElement).value })}
                  />
                  <p class="label whitespace-normal">
                    Only for this source: used by {source_name} and “Subfolder per source.” Leave blank to use
                    the device name. Changes affect future paths, including source folders using
                    {source_name}; existing files and backup-folder markers stay unchanged.
                  </p>
                </fieldset>
                <omb-template-input
                  label="Folder on the device"
                  placeholder="Leave empty to back up the whole device, e.g. DCIM"
                  .prefix=${mappingFor(snapshot, device.id)?.root_path ?? device.name}
                  .value=${d.path_template}
                  .vars=${previewVars(space, scope.mode === "none" ? null : project, sourceBackupName(d, device))}
                  @value-change=${(e: CustomEvent<string>) => set({ path_template: e.detail })}
                ></omb-template-input>
                <label class="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    class="toggle toggle-primary mt-0.5"
                    .checked=${d.offer_wipe}
                    @change=${(e: Event) => set({ offer_wipe: (e.target as HTMLInputElement).checked })}
                  />
                  <span>
                    <span class="font-medium">Offer to wipe once safe</span>
                    <span class="block text-sm text-base-content/60">
                      Before wiping, every non-excluded file must meet the space's required-copy count. Final
                      devices are never wiped.
                    </span>
                  </span>
                </label>
                <fieldset class="fieldset">
                  <legend class="fieldset-legend">Folders to recreate after format</legend>
                  <textarea
                    aria-label="Folders to recreate after format"
                    aria-describedby="omb-format-folders-help"
                    aria-invalid=${folderError ? "true" : "false"}
                    class="textarea w-full"
                    rows="4"
                    .value=${this.folderText}
                    placeholder=${"DCIM/100MEDIA\nPRIVATE/Clips"}
                    @input=${(e: Event) => (this.folderText = (e.target as HTMLTextAreaElement).value)}
                  ></textarea>
                  <p id="omb-format-folders-help" class="label whitespace-normal">
                    One folder path per line, relative to the device root, not the source folder. Nested
                    folders and their parents are created after Quick format (exFAT). Folders from all sources
                    on this device are recreated. Leave blank for none. Delete backed-up files and formatting
                    outside this app are unchanged.
                  </p>
                  ${
                    folderError
                      ? html`<p role="alert" class="text-sm text-error">${folderError}</p>`
                      : nothing
                  }
                </fieldset>
              `
            : nothing
        }
        <section class="flex flex-col gap-2">
          <div>
            <h4 class="font-medium">Projects matched by this source</h4>
            <p class="text-sm text-base-content/60">Choose which projects receive media from this source.</p>
          </div>
          <div class="flex flex-col gap-2">
            ${(
              [
                ["all", "Match all projects"],
                ["selected", "Match selected projects"],
                ["none", "Match no projects"],
              ] as const
            ).map(
              ([mode, label]) =>
                html`<label class="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="omb-source-project-scope"
                    class="radio radio-sm radio-primary"
                    .checked=${scope.mode === mode}
                    @change=${() => setScopeMode(mode)}
                  />
                  <span>${label}</span>
                </label>`,
            )}
          </div>
          ${
            scope.mode === "selected"
              ? html`<div class="rounded-box border border-base-300 p-3 flex flex-col gap-2">
                  ${
                    projects.length
                      ? projects.map(
                          (project) =>
                            html`<label class="flex items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                class="checkbox checkbox-sm"
                                .checked=${scope.project_ids.includes(project.id)}
                                @change=${(e: Event) => {
                                  const checked = (e.target as HTMLInputElement).checked;
                                  const projectIds = checked
                                    ? [...new Set([...scope.project_ids, project.id])]
                                    : scope.project_ids.filter((id) => id !== project.id);
                                  set({ project_scope: { mode: "selected", project_ids: projectIds } });
                                }}
                              />
                              <span>${project.name}</span>
                            </label>`,
                        )
                      : html`<p class="text-sm text-base-content/60">This space has no projects yet.</p>`
                  }
                  ${
                    scope.project_ids.length === 0
                      ? html`<p class="text-xs text-warning">
                          No projects selected; this source will not match any project.
                        </p>`
                      : nothing
                  }
                </div>`
              : nothing
          }
        </section>
      </div>
    `;
    const actions = html`
      ${this.#isNew ? nothing : html`<button class="btn btn-ghost text-error mr-auto" @click=${() => this.#delete()}><omb-icon name="trash"></omb-icon>Remove</button>`}
      <button class="btn btn-ghost" @click=${() => this.dismiss()}>Cancel</button>
      <button class="btn btn-primary" ?disabled=${!device || !!folderError} @click=${() => this.#save()}>
        ${this.#isNew ? "Add source" : "Save"}
      </button>
    `;
    return html`<omb-modal
      heading=${this.#isNew ? "Add source" : `Source · ${sourceTaskName(d, device)}`}
      subheading="Where media comes from: a memory card, camera, drone or any folder."
      icon="log-in"
      @close=${this.onClosed}
      .body=${body}
      .actions=${actions}
    ></omb-modal>`;
  }
}
