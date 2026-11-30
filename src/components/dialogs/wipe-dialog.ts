import { html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { WipeMethod, WipePlan } from "../../api/types";
import type { DialogRequest } from "../../state/dialogs";
import { deviceById } from "../../state/selectors";
import { formatCount, percent } from "../../utils/format";
import { sourceTaskName } from "../../utils/names";
import { DialogBase } from "./dialog-base";

@customElement("omb-wipe-dialog")
export class OmbWipeDialog extends DialogBase<Extract<DialogRequest, { type: "wipe-card" }>> {
  @state() private plan: WipePlan | null = null;
  @state() private method: WipeMethod = "delete_files";
  @state() private confirmed = false;
  @state() private verifyBeforeWipe = true;
  @state() private bypassBackupChecks = false;
  @state() private planError: string | null = null;
  @state() private busy = false;

  override connectedCallback(): void {
    super.connectedCallback();
    this.store.backend
      .planWipe(this.request.sourceId)
      .then((plan) => (this.plan = plan))
      .catch((e) => {
        this.planError = String(e);
        this.store.toast("error", this.planError);
      });
  }

  async #wipe() {
    const verifyBeforeWipe = this.verifyBeforeWipe;
    this.busy = true;
    try {
      await this.store.backend.wipe(
        this.request.sourceId,
        this.method,
        verifyBeforeWipe,
        this.bypassBackupChecks,
      );
      this.store.toast(
        "success",
        (verifyBeforeWipe
          ? "Wipe started. Files will be re-verified before wiping."
          : "Wipe started without re-verifying file contents.") +
          (this.bypassBackupChecks ? " Backup-eligibility checks are bypassed." : ""),
      );
      this.dismiss();
    } catch (e) {
      this.store.toast("error", String(e));
    } finally {
      this.busy = false;
    }
  }

  #methods() {
    const options: [WipeMethod, string, string][] = [
      [
        "delete_files",
        this.bypassBackupChecks ? "Delete source files" : "Delete backed-up files",
        this.bypassBackupChecks
          ? "Removes non-excluded files in this source, even without sufficient backups. Folders stay."
          : "Removes only the files that are verified on the final destinations. Unknown files and folders stay. Recommended.",
      ],
      [
        "quick_format",
        "Quick format (exFAT)",
        "Erases the whole card, including files that were never backed up, then recreates configured folders from this device's sources. Best done in the camera for optimal performance.",
      ],
    ];
    return options.map(
      ([value, title, text]) =>
        html`<label
          class="flex items-start gap-3 rounded-box border p-3 cursor-pointer ${this.method === value ? "border-primary bg-primary/5" : "border-base-300"}"
        >
          <input
            type="radio"
            name="omb-wipe"
            class="radio radio-sm radio-primary mt-0.5"
            ?disabled=${this.busy}
            .checked=${this.method === value}
            @change=${() => {
              this.method = value;
              this.confirmed = false;
            }}
          />
          <span
            ><span class="font-medium">${title}</span
            ><span class="block text-sm text-base-content/60">${text}</span></span
          >
        </label>`,
    );
  }

  override render() {
    const source = this.store.snapshot?.sources.find((s) => s.id === this.request.sourceId);
    const name = source ? deviceById(this.store.snapshot!, source.device_id)?.name : "";
    const p = this.plan;
    const body = this.planError
      ? html`<div role="alert" class="alert alert-error alert-soft"><span>${this.planError}</span></div>`
      : !p
        ? html`<div class="grid place-items-center py-10"><span class="loading loading-spinner"></span></div>`
        : html`
            <div class="flex flex-col gap-4">
              <p class="text-sm">
                ${formatCount(p.files_total)} files on
                ${name}${p.ignored ? html` · <span class="text-base-content/60">${formatCount(p.ignored)} ignored by rules</span>` : nothing}
              </p>
              <ul class="flex flex-col gap-2">
                ${p.copies.map(
                  (c) =>
                    html`<li class="flex items-center gap-3">
                      <omb-icon
                        name=${c.verified >= c.total && c.total > 0 ? "shield-check" : "shield-alert"}
                        class=${c.verified >= c.total && c.total > 0 ? "text-success" : "text-warning"}
                      ></omb-icon>
                      <span class="w-40 truncate">${c.device_name}</span>
                      <progress
                        class="progress ${c.verified >= c.total ? "progress-success" : "progress-warning"} flex-1"
                        value=${percent(c.verified, c.total)}
                        max="100"
                      ></progress>
                      <span class="text-sm text-base-content/60 w-28 text-right"
                        >${formatCount(c.verified)} / ${formatCount(c.total)}</span
                      >
                    </li>`,
                )}
              </ul>
              ${
                p.eligible || p.bypass_allowed
                  ? html`
                      <div class="flex flex-col gap-2">${this.#methods()}</div>
                      <label class="flex items-start gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          class="checkbox checkbox-sm"
                          ?disabled=${this.busy}
                          .checked=${this.verifyBeforeWipe}
                          @change=${(e: Event) =>
                            (this.verifyBeforeWipe = (e.target as HTMLInputElement).checked)}
                        />
                        <span>
                          <span class="font-medium">Verify files before wiping (recommended)</span>
                          <span class="block text-base-content/60">
                            Reads and hashes the files again. This can take as long as reading all their
                            contents from the device.
                          </span>
                        </span>
                      </label>
                      <label class="flex items-start gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          class="checkbox checkbox-sm checkbox-error"
                          ?disabled=${this.busy}
                          .checked=${this.bypassBackupChecks}
                          @change=${(e: Event) => {
                            this.bypassBackupChecks = (e.target as HTMLInputElement).checked;
                            this.confirmed = false;
                          }}
                        />
                        <span>
                          <span class="font-medium">Bypass backup-eligibility checks</span>
                          <span class="block text-base-content/60">
                            Allows wiping without sufficient backed-up copies. Files with no verified identity
                            also require disabling file verification above.
                          </span>
                        </span>
                      </label>
                      ${
                        !p.eligible && !this.bypassBackupChecks
                          ? html`<div role="alert" class="alert alert-error alert-soft text-sm">
                              <span>Not safe to wipe yet: ${p.reason}</span>
                            </div>`
                          : nothing
                      }
                      <div role="alert" class="alert alert-warning alert-soft text-sm">
                        <omb-icon name="triangle-alert"></omb-icon>
                        <span
                          >${
                            this.bypassBackupChecks
                              ? "Backup-eligibility checks are bypassed. Files that are not safely backed up may be permanently lost. "
                              : ""
                          }${
                            this.verifyBeforeWipe
                              ? "Before wiping, files are hashed again and compared with the catalog. If anything changed, nothing is wiped."
                              : "File contents will not be checked again. Changes or corruption since backup may go undetected and be lost." +
                                (this.bypassBackupChecks ? "" : " Backup-eligibility checks still apply.")
                          }</span
                        >
                      </div>
                      <label class="flex items-center gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          class="checkbox checkbox-sm checkbox-error"
                          ?disabled=${this.busy}
                          .checked=${this.confirmed}
                          @change=${(e: Event) => (this.confirmed = (e.target as HTMLInputElement).checked)}
                        />
                        I understand this can't be undone
                      </label>
                    `
                  : html`<div role="alert" class="alert alert-error alert-soft text-sm">
                      <omb-icon name="circle-alert"></omb-icon><span>Not safe to wipe yet: ${p.reason}</span>
                    </div>`
              }
            </div>
          `;
    const actions = html`
      <button class="btn btn-ghost" @click=${() => this.dismiss()}>Cancel</button>
      <button
        class="btn btn-error"
        ?disabled=${!(p?.eligible || (p?.bypass_allowed && this.bypassBackupChecks)) || !this.confirmed || this.busy}
        @click=${() => this.#wipe()}
      >
        ${this.busy ? html`<span class="loading loading-spinner loading-sm"></span>` : html`<omb-icon name="eraser"></omb-icon>`}Wipe
        ${name}
      </button>
    `;
    const identity = source
      ? `${sourceTaskName(source, deviceById(this.store.snapshot!, source.device_id))} · Device: ${name ?? ""} · ${source.path_template || "Whole device"}`
      : (name ?? "");
    return html`<omb-modal
      heading="Wipe card"
      subheading=${identity}
      icon="eraser"
      @close=${this.onClosed}
      .body=${body}
      .actions=${actions}
    ></omb-modal>`;
  }
}
