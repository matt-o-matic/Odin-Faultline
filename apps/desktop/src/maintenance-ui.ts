import type {
  DeviceHardwareUpgradeProgress,
  LocalUpdateHistoryEntry,
} from "@faultline/contracts";
import type {
  DesktopManagerApi,
  DesktopStatus,
} from "./types.js";

interface MaintenanceUiCallbacks {
  refresh(announce?: boolean): Promise<void>;
  openAddRole(trigger: HTMLElement): Promise<void>;
  notice(message: string, tone: "neutral" | "success" | "error"): void;
}

export class MaintenanceUi {
  private current?: Extract<DesktopStatus, { installed: true }>;
  private trigger?: HTMLElement;
  private triggerAction?: string;
  private actionSignature?: string;
  private historySignature?: string;
  private busy = false;
  private hardwareProgress?: DeviceHardwareUpgradeProgress;
  private hardwareError?: string;
  private hardwareChecking = false;
  private hardwareRunning = false;
  private hardwareEpoch = 0;

  constructor(
    private readonly api: DesktopManagerApi,
    private readonly callbacks: MaintenanceUiCallbacks,
  ) {
    element("#maintenance-refresh").addEventListener(
      "click",
      () => void callbacks.refresh(true),
    );
    element("#removal-close").addEventListener("click", () => this.close());
    for (const closer of elements("[data-close-removal]")) {
      closer.addEventListener("click", () => this.close());
    }
    element("#removal-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.remove(false);
    });
    element("#offline-remove-submit").addEventListener(
      "click",
      () => void this.remove(true),
    );
  }

  render(value: DesktopStatus): void {
    this.current = value.installed ? value : undefined;
    const actionSignature = JSON.stringify(value.installed
      ? {
        actions: value.actions,
        managerVersion: value.status.managerVersion,
        desiredVersion: value.status.desiredVersion,
      }
      : value);
    if (actionSignature !== this.actionSignature) {
      this.actionSignature = actionSignature;
      this.renderActions();
    }
    if (this.current?.actions.canUpgradeHardware) void this.refreshHardware();
    const history = value.installed ? value.status.updateHistory ?? [] : [];
    const historySignature = JSON.stringify(history);
    if (historySignature !== this.historySignature) {
      this.historySignature = historySignature;
      this.renderHistory(history);
    }
  }

  visible(): boolean {
    return !element("#removal-dialog").hidden;
  }

  overlay(): HTMLElement {
    return element("#removal-dialog");
  }

  close(force = false): void {
    if (this.busy && !force) return;
    const dialog = element("#removal-dialog");
    if (dialog.hidden) return;
    dialog.hidden = true;
    document.body.classList.remove("dialog-open");
    this.resetRemoval();
    const fallback = this.triggerAction
      ? document.querySelector<HTMLElement>(
        `[data-maintenance-action="${this.triggerAction}"]`,
      )
      : undefined;
    (this.trigger?.isConnected ? this.trigger : fallback)?.focus();
    this.trigger = undefined;
    this.triggerAction = undefined;
  }

  private renderActions(): void {
    const container = element("#maintenance-actions");
    const focusedAction = document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.maintenanceAction
      : undefined;
    container.replaceChildren();
    const current = this.current;
    if (!current) {
      container.append(emptyState(
        "No installed Device",
        "Enroll this machine before running lifecycle actions.",
      ));
      return;
    }
    if (!current.actions.enabled) {
      container.append(emptyState(
        "Lifecycle actions unavailable",
        current.actions.unavailableDetail
          ?? "This installation cannot run lifecycle actions.",
      ));
      return;
    }
    if (current.actions.canUpgradeHardware) {
      const hardware = document.createElement("div");
      hardware.id = "hardware-protection";
      container.append(hardware);
      this.renderHardware();
    }
    container.append(actionRow({
      title: "Repair installed endpoints",
      detail: `Verify and restore the signed ${
        current.actions.repairRoles.map(sentence).join(" and ")
      } release without replacing Device identity.`,
      label: "Repair",
      key: "repair",
      action: (button) => void this.repair(button),
    }));
    container.append(actionRow({
      title: "Check for broker-selected update",
      detail: releaseDetail(current),
      label: "Check now",
      key: "update",
      action: (button) => void this.reconcileUpdate(button),
    }));
    if (current.actions.addRoles.length) {
      const role = current.actions.addRoles[0]!;
      container.append(actionRow({
        title: `Add ${sentence(role)}`,
        detail: "Use a Device-bound 24-hour pairing key from the Hub.",
        label: "Add role",
        key: `add-${role}`,
        action: (button) => void this.callbacks.openAddRole(button),
      }));
    }
    if (current.actions.canRemoveDevice) {
      container.append(actionRow({
        title: "Remove an endpoint or this Device",
        detail: "Notify the Hub first; local-only cleanup requires a separate confirmation.",
        label: "Remove…",
        key: "remove",
        danger: true,
        action: (button) => this.openRemoval(button),
      }));
    }
    if (focusedAction) container.querySelector<HTMLElement>(
      `[data-maintenance-action="${focusedAction}"]`,
    )?.focus();
    if (this.hardwareRunning) {
      for (const button of container.querySelectorAll("button")) button.disabled = true;
    }
  }

  private async refreshHardware(): Promise<void> {
    if (this.hardwareChecking || this.hardwareRunning) return;
    this.hardwareChecking = true;
    this.renderHardware();
    const epoch = this.hardwareEpoch;
    try {
      const progress = await this.api.hardwareUpgradeStatus();
      if (epoch !== this.hardwareEpoch) return;
      this.hardwareProgress = progress;
      this.hardwareError = undefined;
    } catch (error) {
      if (epoch !== this.hardwareEpoch) return;
      this.hardwareError = message(error, "Hardware protection status could not be checked.");
    } finally {
      this.hardwareChecking = false;
      if (epoch === this.hardwareEpoch) this.renderHardware();
    }
  }

  private renderHardware(): void {
    const container = document.querySelector<HTMLElement>("#hardware-protection");
    if (!container) return;
    const focused = container.contains(document.activeElement);
    const progress = this.hardwareProgress;
    const complete = progress?.phase === "complete";
    const bindingProtected = !progress
      && this.current?.status.assuranceLevel === "hardware_bound";
    const row = actionRow({
      title: "Hardware protection",
      detail: this.hardwareError ?? progress?.detail
        ?? (bindingProtected ? "Device binding is already hardware protected."
          : "Protect this Device's existing identity with the Mac's Secure Enclave. Device and endpoint IDs stay the same."),
      label: this.hardwareRunning ? "Enabling…" : complete || bindingProtected ? "Refresh status"
        : progress ? "Resume" : this.hardwareError ? "Try again" : "Enable hardware protection",
      key: "hardware",
      action: (button) => void (complete || bindingProtected ? this.refreshHardware() : this.upgradeHardware(button)),
    });
    const content = row.querySelector("div")!;
    const state = document.createElement("p");
    state.setAttribute("role", "status");
    state.textContent = this.hardwareRunning ? "Enabling hardware protection…"
      : this.hardwareError ? "Needs attention. Check the connection and try again."
      : complete ? "Hardware protection enabled."
      : progress ? hardwarePhase(progress.phase)
      : this.hardwareChecking ? "Checking current protection…"
      : bindingProtected ? "Endpoint protection has not been checked." : "Ready to enable";
    if (state.textContent !== progress?.detail) content.append(state);
    const statuses = document.createElement("ul");
    const binding = document.createElement("li");
    binding.textContent = `Device binding: ${progress ? sentence(progress.binding)
      : this.current?.status.assuranceLevel === "hardware_bound" ? "Hardware protected" : "Software key"}`;
    statuses.append(binding);
    const endpoints = progress?.endpoints ?? this.current?.status.endpoints
      .filter((endpoint) => endpoint.installed)
      .map((endpoint) => ({ role: endpoint.role, state: "Not checked", message: undefined })) ?? [];
    for (const endpoint of endpoints) {
      const item = document.createElement("li");
      item.textContent = `${sentence(endpoint.role)}: ${endpoint.state === "succeeded"
        ? "Hardware protected" : sentence(endpoint.state)}${endpoint.message ? `. ${endpoint.message}` : ""}`;
      statuses.append(item);
    }
    content.append(statuses);
    row.querySelector("button")!.disabled = this.hardwareRunning;
    row.setAttribute("aria-busy", String(this.hardwareRunning));
    row.id = "hardware-protection";
    container.replaceWith(row);
    if (focused) row.querySelector("button")!.focus();
  }

  private async upgradeHardware(button: HTMLButtonElement): Promise<void> {
    if (this.hardwareRunning) return;
    this.hardwareEpoch++;
    this.hardwareRunning = true;
    this.hardwareError = undefined;
    this.renderHardware();
    for (const control of element("#maintenance-actions").querySelectorAll("button")) control.disabled = true;
    await this.action(button, "Enabling…", async () => {
      try {
        this.hardwareProgress = await this.api.hardwareUpgrade();
        const result = this.hardwareProgress;
        this.callbacks.notice(result.detail ?? (result.phase === "complete"
          ? "Hardware protection enabled."
          : "Hardware protection is incomplete. Resume to continue."),
        result.phase === "complete" ? "success" : result.phase === "failed" ? "error" : "neutral");
      } catch (error) {
        this.hardwareError = message(error, "Hardware protection could not finish. Resume to continue.");
        throw error;
      } finally {
        this.hardwareRunning = false;
        this.renderActions();
      }
    });
    document.querySelector<HTMLButtonElement>("[data-maintenance-action=hardware]")?.focus();
  }

  private renderHistory(history: LocalUpdateHistoryEntry[]): void {
    const container = element("#update-history");
    container.replaceChildren();
    if (!history.length) {
      container.append(emptyState(
        "No completed updates yet",
        "Signed update and rollback outcomes will appear here.",
      ));
      return;
    }
    for (const entry of history) {
      const article = document.createElement("article");
      article.className = "result-row update-history-row";
      article.innerHTML = `
        <span class="result-mark ${escapeHtml(entry.state)}" aria-hidden="true">${
          entry.state === "healthy" ? "✓" : "!"
        }</span>
        <div>
          <h3>${escapeHtml(entry.fromVersion)} → ${escapeHtml(entry.toVersion)}</h3>
          <p>${escapeHtml(entry.detail ?? dateTime(entry.completedAt))}</p>
        </div>
        <span class="result-state">${escapeHtml(sentence(entry.state))}</span>
      `;
      container.append(article);
    }
  }

  private async repair(button: HTMLButtonElement): Promise<void> {
    const roles = this.current?.actions.repairRoles;
    if (!roles?.length) return;
    await this.action(button, "Repairing…", async () => {
      const result = await this.api.repair({ roles });
      this.callbacks.notice(result.message, "success");
    });
  }

  private async reconcileUpdate(button: HTMLButtonElement): Promise<void> {
    await this.action(button, "Checking…", async () => {
      const result = await this.api.reconcileUpdate();
      this.callbacks.notice(result.message, "success");
    });
  }

  private async action(
    button: HTMLButtonElement,
    progress: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const prior = button.textContent;
    button.disabled = true;
    button.textContent = progress;
    try {
      await run();
      await this.callbacks.refresh();
    } catch (error) {
      this.callbacks.notice(message(error, "Lifecycle action failed."), "error");
    } finally {
      button.disabled = false;
      button.textContent = prior;
    }
  }

  private openRemoval(trigger: HTMLElement): void {
    const current = this.current;
    if (!current) return;
    this.trigger = trigger;
    this.triggerAction = trigger.dataset.maintenanceAction;
    const scope = element<HTMLSelectElement>("#removal-scope");
    scope.replaceChildren(option("device", "Entire Device"));
    for (const role of current.actions.removableRoles) {
      scope.append(option(role, `${sentence(role)} endpoint only`));
    }
    this.resetRemoval();
    const dialog = element("#removal-dialog");
    dialog.hidden = false;
    document.body.classList.add("dialog-open");
    scope.focus();
  }

  private async remove(allowOffline: boolean): Promise<void> {
    if (this.busy) return;
    const scope = element<HTMLSelectElement>("#removal-scope").value;
    const endpointRole = scope === "developer" || scope === "intake"
      ? scope
      : undefined;
    this.setBusy(true);
    element("#removal-error").hidden = true;
    try {
      const result = await this.api.remove({
        endpointRole,
        removeWorktrees:
          element<HTMLInputElement>("#remove-worktrees").checked,
        removeMetadata:
          element<HTMLInputElement>("#remove-metadata").checked,
        allowOffline,
      });
      this.callbacks.notice(result.message, "success");
      this.close(true);
      await this.callbacks.refresh();
    } catch (error) {
      this.setBusy(false);
      const detail = message(error, "Removal could not start.");
      if (!allowOffline) {
        text("#offline-removal-detail", detail);
        element("#offline-removal-warning").hidden = false;
        element("#offline-remove-submit").hidden = false;
        element("#offline-remove-submit").focus();
      } else {
        text("#removal-error", detail);
        element("#removal-error").hidden = false;
      }
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const control of elements<
      HTMLButtonElement | HTMLInputElement | HTMLSelectElement
    >("#removal-dialog button, #removal-dialog input, #removal-dialog select")) {
      control.disabled = busy;
    }
    element("#removal-form").setAttribute("aria-busy", String(busy));
  }

  private resetRemoval(): void {
    element<HTMLInputElement>("#remove-worktrees").checked = false;
    element<HTMLInputElement>("#remove-metadata").checked = true;
    element("#offline-removal-warning").hidden = true;
    element("#offline-remove-submit").hidden = true;
    element("#removal-error").hidden = true;
  }
}

function hardwarePhase(phase: DeviceHardwareUpgradeProgress["phase"]): string {
  switch (phase) {
    case "prepared": return "Hardware keys prepared. Continue to enable protection.";
    case "hub-accepted": return "Updating local protection.";
    case "records-updated":
    case "waiting-endpoints": return "Waiting for endpoint protection.";
    case "failed": return "Needs attention. Resume to continue.";
    case "complete": return "Hardware protection enabled.";
  }
}

function actionRow(input: {
  title: string;
  detail: string;
  label: string;
  key: string;
  danger?: boolean;
  action(button: HTMLButtonElement): void;
}): HTMLElement {
  const article = document.createElement("article");
  article.className = "maintenance-row";
  const content = document.createElement("div");
  const title = document.createElement("h3");
  title.textContent = input.title;
  const detail = document.createElement("p");
  detail.textContent = input.detail;
  content.append(title, detail);
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button ${input.danger ? "danger-button" : "secondary"}`;
  button.textContent = input.label;
  button.dataset.maintenanceAction = input.key;
  button.addEventListener("click", () => input.action(button));
  article.append(content, button);
  return article;
}

function emptyState(title: string, detail: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "empty-state";
  const heading = document.createElement("h3");
  heading.textContent = title;
  const copy = document.createElement("p");
  copy.textContent = detail;
  node.append(heading, copy);
  return node;
}

function option(value: string, label: string): HTMLOptionElement {
  const node = document.createElement("option");
  node.value = value;
  node.textContent = label;
  return node;
}

function releaseDetail(
  current: Extract<DesktopStatus, { installed: true }>,
): string {
  const { status } = current;
  return status.desiredVersion && status.desiredVersion !== status.managerVersion
    ? `Current ${status.managerVersion}; Hub selected ${status.desiredVersion}.`
    : `Current ${status.managerVersion}; no different Hub release is pending.`;
}

function dateTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function sentence(value: string): string {
  const spaced = value.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message.slice(0, 500) : fallback;
}

function text(selector: string, value: string): void {
  element(selector).textContent = value;
}

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const value = document.querySelector<T>(selector);
  if (!value) throw new Error(`Missing desktop UI element ${selector}.`);
  return value;
}

function elements<T extends HTMLElement = HTMLElement>(selector: string): T[] {
  return [...document.querySelectorAll<T>(selector)];
}
