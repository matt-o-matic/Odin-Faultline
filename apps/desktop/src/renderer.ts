import type {
  LocalDeviceStatusProjection,
  LocalDiagnosticResult,
  LocalEndpointStatus,
} from "@faultline/contracts";
import type {
  LocalLogExcerpt,
  LocalNotificationEvent,
} from "@faultline/local-manager";
import type {
  DesktopEnrollmentState,
  DesktopLogComponent,
  DesktopStatus,
} from "./types.js";
import { MaintenanceUi } from "./maintenance-ui.js";
import { PrivilegeNarrationUi } from "./privilege-narration-ui.js";

const api = window.faultlineDesktop;
const views = ["overview", "diagnostics", "logs", "maintenance"] as const;
type View = typeof views[number];
let drawerTrigger: HTMLElement | undefined;
let enrollmentTrigger: HTMLElement | undefined;
let enrollmentBusy = false;
let reducedAssuranceRequired = false;
let addRoleMode = false;
let currentHostname = "";
const privilegeNarration = new PrivilegeNarrationUi(
  element("#privilege-narration"),
  {
    dialog: element("#privilege-confirmation-dialog"),
    content: element("#privilege-confirmation-content"),
    cancel: element<HTMLButtonElement>("#privilege-confirmation-cancel"),
    continue: element<HTMLButtonElement>("#privilege-confirmation-continue"),
  },
  (id, approved) => api.acknowledgePrivilegeNarration(id, approved),
);
const maintenanceUi = new MaintenanceUi(api, {
  refresh: (announce = false) => loadStatus(announce),
  openAddRole: (trigger) => openEnrollmentDialog(trigger),
  notice: showNotice,
});

api.onPrivilegeNarration((event) => {
  privilegeNarration.render(event);
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      if (privilegeNarration.isCurrent(event.id)
        && !privilegeNarration.awaitingConfirmation()) {
        api.acknowledgePrivilegeNarration(event.id, true);
      }
    });
  });
});

for (const button of elements(".nav-button")) {
  button.addEventListener("click", () => {
    const view = button.dataset.view;
    if (isView(view)) showView(view);
  });
}

element("#theme-button").addEventListener("click", cycleTheme);
element("#hub-button").addEventListener("click", () =>
  runAction("Opening the Hub…", () => api.openHub()));
element("#refresh-button").addEventListener("click", () => void loadStatus(true));
element("#doctor-button").addEventListener("click", () => void loadDiagnostics());
element("#support-bundle-button").addEventListener(
  "click",
  () => void createSupportBundle(),
);
element("#notifications-refresh").addEventListener(
  "click",
  () => void loadNotifications(true),
);
element("#logs-button").addEventListener("click", () => void loadLogs());
element("#log-component").addEventListener("change", () => void loadLogs());
element("#drawer-close").addEventListener("click", closeDrawer);
for (const closer of elements("[data-close-drawer]")) {
  closer.addEventListener("click", closeDrawer);
}
element("#enrollment-close").addEventListener("click", () => closeEnrollmentDialog());
for (const closer of elements("[data-close-enrollment]")) {
  closer.addEventListener("click", () => closeEnrollmentDialog());
}
element("#enrollment-open-hub").addEventListener("click", () =>
  runAction("Opening the Hub…", () => api.openHub()));
element("#enrollment-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void startEnrollment();
});
element("#enrollment-resume-button").addEventListener("click", () =>
  void resumeEnrollment());
element("#enrollment-cancel-setup").addEventListener("click", () =>
  void cancelEnrollment());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (maintenanceUi.visible()) maintenanceUi.close();
    else if (!element("#enrollment-dialog").hidden) closeEnrollmentDialog();
    else closeDrawer();
  }
  if (event.key === "Tab") trapOverlayFocus(event);
});

initializeTheme();
showView("overview");
void loadStatus();
window.setInterval(() => void loadStatus(), 15_000);

async function loadStatus(announce = false): Promise<void> {
  try {
    const next = await api.status();
    renderStatus(next);
    if (announce) showNotice("Local Device state refreshed.", "success");
  } catch (error) {
    showNotice(message(error, "Local Device state is unavailable."), "error");
    setPill("Unavailable", "danger");
  }
}

function renderStatus(value: DesktopStatus): void {
  maintenanceUi.render(value);
  renderSupportAvailability(value.installed);
  element("#overview-loading").hidden = true;
  element("#overview-content").hidden = false;
  text("#platform-label", platformLabel(value));
  currentHostname = value.installed ? value.status.hostname : value.hostname;
  text("#manager-version", `App ${value.appVersion}`);
  if (!value.installed) {
    text("#device-name", value.hostname);
    text("#device-host", "Faultline is not enrolled on this machine.");
    text("#enrollment-state", "Not enrolled");
    text("#assurance-state", "Unavailable");
    text("#release-state", "Not installed");
    setPill("Not enrolled", "warning");
    renderEnrollmentEmptyState();
    return;
  }
  const status = value.status;
  text("#device-name", status.friendlyName);
  text("#device-host", `${status.hostname} · ${status.deviceId ?? "Setup in progress"}`);
  text("#enrollment-state", sentence(status.enrollmentState));
  text(
    "#assurance-state",
    status.assuranceLevel === "hardware_bound"
      ? "Hardware bound"
      : status.assuranceLevel === "reduced" ? "Reduced assurance" : "Pending",
  );
  text(
    "#release-state",
    status.desiredVersion && status.desiredVersion !== status.managerVersion
      ? `${status.managerVersion} → ${status.desiredVersion}`
      : status.managerVersion,
  );
  setPill(sentence(status.brokerConnection), connectionTone(status.brokerConnection));
  if (element("#endpoint-drawer").hidden) renderEndpoints(status);
}

function renderEnrollmentEmptyState(): void {
  if (document.querySelector("#enrollment-empty-state")) return;
  const state = emptyState(
    "No installed endpoints",
    "Enter a 24-hour pairing key from the Hub to enroll this machine.",
  );
  state.id = "enrollment-empty-state";
  const actions = document.createElement("div");
  actions.className = "empty-actions";
  const enroll = document.createElement("button");
  enroll.type = "button";
  enroll.className = "button primary";
  enroll.textContent = "Enroll this Device";
  enroll.addEventListener("click", () => void openEnrollmentDialog(enroll));
  const hub = document.createElement("button");
  hub.type = "button";
  hub.className = "button quiet";
  hub.textContent = "Open Hub";
  hub.addEventListener("click", () =>
    runAction("Opening the Hub…", () => api.openHub()));
  actions.append(enroll, hub);
  state.append(actions);
  element("#endpoint-list").replaceChildren(state);
}

function renderEndpoints(status: LocalDeviceStatusProjection): void {
  const focusedRole = document.activeElement instanceof HTMLElement
    ? document.activeElement.dataset.endpointRole
    : undefined;
  const list = element("#endpoint-list");
  list.replaceChildren();
  if (!status.endpoints.length) {
    list.append(emptyState(
      "No endpoints installed",
      status.enrollmentState === "setup"
        ? "Installation is still preparing its authorized roles."
        : "Use a role-authorized pairing key to add Developer or Intake.",
    ));
    return;
  }
  for (const endpoint of status.endpoints) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "endpoint-row";
    button.dataset.endpointRole = endpoint.role;
    button.innerHTML = `
      <span class="endpoint-mark ${escapeHtml(endpoint.healthState)}" aria-hidden="true"></span>
      <span class="endpoint-main">
        <strong>${escapeHtml(sentence(endpoint.role))}</strong>
        <span>${escapeHtml(endpoint.installedVersion ?? "Version pending")} · ${escapeHtml(sentence(endpoint.lifecycleState))}</span>
      </span>
      <span class="endpoint-state ${escapeHtml(connectionTone(endpoint.connectionState))}">
        ${escapeHtml(sentence(endpoint.connectionState))}
      </span>
      <span class="endpoint-chevron" aria-hidden="true">›</span>
    `;
    button.setAttribute("aria-label", `View ${endpoint.role} endpoint details`);
    button.addEventListener("click", () => openEndpointDrawer(endpoint, button));
    list.append(button);
  }
  const missingRole = (["developer", "intake"] as const).find((role) =>
    !status.endpoints.some((endpoint) => endpoint.role === role));
  if (missingRole && status.enrollmentState === "active") {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "endpoint-row";
    add.innerHTML = `
      <span class="endpoint-mark unknown" aria-hidden="true"></span>
      <span class="endpoint-main">
        <strong>Add ${escapeHtml(sentence(missingRole))}</strong>
        <span>Use a Device-bound pairing key from the Hub</span>
      </span>
      <span class="endpoint-state warning">Set up</span>
      <span class="endpoint-chevron" aria-hidden="true">›</span>
    `;
    add.addEventListener("click", () => void openEnrollmentDialog(add));
    list.append(add);
  }
  if (focusedRole) {
    list.querySelector<HTMLElement>(`[data-endpoint-role="${focusedRole}"]`)?.focus();
  }
}

function openEndpointDrawer(endpoint: LocalEndpointStatus, trigger: HTMLElement): void {
  drawerTrigger = trigger;
  text("#drawer-title", `${sentence(endpoint.role)} endpoint`);
  const capabilities = endpoint.capabilitySummary.length
    ? endpoint.capabilitySummary.map((capability) => `
        <li>
          <span>${escapeHtml(capability.id)}</span>
          <strong>${escapeHtml(sentence(capability.state))}</strong>
          ${capability.detail ? `<small>${escapeHtml(capability.detail)}</small>` : ""}
        </li>`).join("")
    : "<li><span>No capabilities reported</span></li>";
  element("#drawer-content").innerHTML = `
    <dl class="detail-grid">
      <div><dt>Lifecycle</dt><dd>${escapeHtml(sentence(endpoint.lifecycleState))}</dd></div>
      <div><dt>Health</dt><dd>${escapeHtml(sentence(endpoint.healthState))}</dd></div>
      <div><dt>Readiness</dt><dd>${escapeHtml(sentence(endpoint.readinessState))}</dd></div>
      <div><dt>Connection</dt><dd>${escapeHtml(sentence(endpoint.connectionState))}</dd></div>
      <div><dt>Installed release</dt><dd>${escapeHtml(endpoint.installedVersion ?? "Pending")}</dd></div>
      <div><dt>Owning user</dt><dd>${escapeHtml(endpoint.owningUserLabel ?? "Machine scope")}</dd></div>
    </dl>
    <section class="drawer-section">
      <h3>Capabilities</h3>
      <ul class="capability-list">${capabilities}</ul>
    </section>
  `;
  const drawer = element("#endpoint-drawer");
  drawer.hidden = false;
  document.body.classList.add("drawer-open");
  element("#drawer-close").focus();
}

function closeDrawer(): void {
  const drawer = element("#endpoint-drawer");
  if (drawer.hidden) return;
  drawer.hidden = true;
  document.body.classList.remove("drawer-open");
  drawerTrigger?.focus();
  drawerTrigger = undefined;
}

async function openEnrollmentDialog(trigger: HTMLElement): Promise<void> {
  enrollmentTrigger = trigger;
  const dialog = element("#enrollment-dialog");
  dialog.hidden = false;
  document.body.classList.add("dialog-open");
  showEnrollmentState("loading");
  element("#enrollment-close").focus();
  await loadEnrollmentState();
}

async function loadEnrollmentState(): Promise<void> {
  try {
    renderEnrollmentState(await api.enrollment());
  } catch (error) {
    renderEnrollmentState({
      available: false,
      phase: "unavailable",
      detail: message(error, "Enrollment state is unavailable."),
    });
  }
}

function renderEnrollmentState(state: DesktopEnrollmentState): void {
  if (!state.available) {
    text("#enrollment-unavailable-detail", state.detail);
    showEnrollmentState("unavailable");
    element("#enrollment-open-hub").focus();
    return;
  }
  text(
    "#enrollment-release",
    `${state.release.version} · ${sentence(state.release.platform)} ${state.release.architecture}`,
  );
  text(
    "#enrollment-assurance",
    state.capability.assuranceLevel === "hardware_bound"
      ? `Hardware bound · ${sentence(state.capability.provider)}`
      : `Reduced · ${sentence(state.capability.provider)}`,
  );
  text("#enrollment-capability-detail", state.capability.detail);
  text("#enrollment-resume-detail", state.capability.detail);
  addRoleMode = state.phase === "add-role";
  const reduced = state.capability.assuranceLevel === "reduced" && !addRoleMode;
  reducedAssuranceRequired = reduced;
  element("#reduced-assurance-warning").hidden = !reduced;
  element<HTMLInputElement>("#reduced-assurance-ack").checked = false;
  if (state.phase === "resumable" || state.phase === "expired") {
    const expired = state.phase === "expired";
    const cancel = element<HTMLButtonElement>("#enrollment-cancel-setup");
    const resume = element<HTMLButtonElement>("#enrollment-resume-button");
    cancel.hidden = !state.cancellable;
    resume.hidden = expired;
    text(
      "#enrollment-resume-heading",
      expired
        ? "Setup authorization expired"
        : "Protected setup is ready to resume",
    );
    text(
      "#enrollment-resume-description",
      expired
        ? "This setup can no longer be resumed. Cancel it to release the pairing-key reservation and remove staged Faultline components."
        : state.cancellable
        ? "The pairing key was already accepted and is not needed again. Resume the broker-bound transaction or cancel it and remove staged components."
        : "The broker has finalized this Device. Resume setup to finish local activation; the completed enrollment can no longer be cancelled.",
    );
    showEnrollmentState("resume");
    (expired ? cancel : resume).focus();
    return;
  }
  element<HTMLButtonElement>("#enrollment-resume-button").hidden = false;
  const friendlyField = element("#enrollment-friendly-name-field");
  const friendlyName = element<HTMLInputElement>("#enrollment-friendly-name");
  friendlyField.hidden = addRoleMode;
  friendlyName.required = !addRoleMode;
  if (!addRoleMode && !friendlyName.value) friendlyName.value = currentHostname;
  const missingRole = (["developer", "intake"] as const).find((role) =>
    !state.installedRoles?.includes(role));
  text(
    "#enrollment-submit",
    addRoleMode && missingRole
      ? `Add ${sentence(missingRole)}`
      : "Enroll Device",
  );
  if (addRoleMode && missingRole) {
    text(
      "#enrollment-capability-detail",
      `This installation will reuse the existing Device identity and add only ${sentence(missingRole)}.`,
    );
  }
  showEnrollmentState("ready");
  element<HTMLInputElement>("#enrollment-pairing-key").focus();
}

function showEnrollmentState(
  state: "loading" | "unavailable" | "ready" | "resume",
): void {
  element("#enrollment-loading").hidden = state !== "loading";
  element("#enrollment-unavailable").hidden = state !== "unavailable";
  element("#enrollment-ready").hidden = state !== "ready";
  element("#enrollment-resume").hidden = state !== "resume";
}

async function startEnrollment(): Promise<void> {
  if (enrollmentBusy) return;
  const pairingInput = element<HTMLInputElement>("#enrollment-pairing-key");
  const friendlyInput = element<HTMLInputElement>("#enrollment-friendly-name");
  const acknowledgement = element<HTMLInputElement>("#reduced-assurance-ack");
  if (reducedAssuranceRequired && !acknowledgement.checked) {
    text(
      "#enrollment-error",
      "Acknowledge the reduced-assurance warning before continuing.",
    );
    element("#enrollment-error").hidden = false;
    acknowledgement.focus();
    return;
  }
  const pairingKey = pairingInput.value;
  pairingInput.value = "";
  hideEnrollmentErrors();
  setEnrollmentBusy(true);
  try {
    const result = await api.startEnrollment({
      pairingKey,
      friendlyName: addRoleMode
        ? undefined
        : friendlyInput.value.trim() || undefined,
      reducedAssuranceAcknowledged: acknowledgement.checked,
    });
    showNotice(result.message, "success");
    closeEnrollmentDialog(true);
    await loadStatus();
  } catch (error) {
    setEnrollmentBusy(false);
    text("#enrollment-error", message(error, "Enrollment failed."));
    element("#enrollment-error").hidden = false;
    await loadEnrollmentState();
  } finally {
    if (enrollmentBusy) setEnrollmentBusy(false);
  }
}

async function resumeEnrollment(): Promise<void> {
  if (enrollmentBusy) return;
  hideEnrollmentErrors();
  setEnrollmentBusy(true);
  try {
    const result = await api.resumeEnrollment();
    showNotice(result.message, "success");
    closeEnrollmentDialog(true);
    await loadStatus();
  } catch (error) {
    setEnrollmentBusy(false);
    text("#enrollment-resume-error", message(error, "Enrollment could not resume."));
    element("#enrollment-resume-error").hidden = false;
    element("#enrollment-resume-button").focus();
  } finally {
    if (enrollmentBusy) setEnrollmentBusy(false);
  }
}

async function cancelEnrollment(): Promise<void> {
  if (enrollmentBusy) return;
  hideEnrollmentErrors();
  setEnrollmentBusy(true);
  try {
    const result = await api.cancelEnrollment();
    showNotice(result.message, "success");
    setEnrollmentBusy(false);
    await loadEnrollmentState();
  } catch (error) {
    setEnrollmentBusy(false);
    text("#enrollment-resume-error", message(error, "Enrollment could not be cancelled."));
    element("#enrollment-resume-error").hidden = false;
    const resume = element<HTMLButtonElement>("#enrollment-resume-button");
    (resume.hidden
      ? element<HTMLButtonElement>("#enrollment-cancel-setup")
      : resume).focus();
  } finally {
    if (enrollmentBusy) setEnrollmentBusy(false);
  }
}

function closeEnrollmentDialog(force = false): void {
  if (enrollmentBusy && !force) return;
  const dialog = element("#enrollment-dialog");
  if (dialog.hidden) return;
  dialog.hidden = true;
  document.body.classList.remove("dialog-open");
  element<HTMLInputElement>("#enrollment-pairing-key").value = "";
  hideEnrollmentErrors();
  enrollmentTrigger?.focus();
  enrollmentTrigger = undefined;
}

function setEnrollmentBusy(busy: boolean): void {
  enrollmentBusy = busy;
  element("#enrollment-body").setAttribute("aria-busy", String(busy));
  for (const control of elements<HTMLButtonElement | HTMLInputElement>(
    "#enrollment-dialog button, #enrollment-dialog input",
  )) {
    control.disabled = busy;
  }
}

function hideEnrollmentErrors(): void {
  element("#enrollment-error").hidden = true;
  element("#enrollment-resume-error").hidden = true;
}

async function loadDiagnostics(): Promise<void> {
  const button = element<HTMLButtonElement>("#doctor-button");
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    renderDiagnostics(await api.doctor());
  } catch (error) {
    showNotice(message(error, "Diagnostics could not run."), "error");
  } finally {
    button.disabled = false;
    button.textContent = "Run diagnostics";
  }
}

function renderDiagnostics(results: LocalDiagnosticResult[]): void {
  const list = element("#diagnostic-list");
  list.replaceChildren();
  for (const result of results) {
    const item = document.createElement("article");
    item.className = "result-row";
    item.innerHTML = `
      <span class="result-mark ${escapeHtml(result.state)}" aria-hidden="true">${result.state === "pass" ? "✓" : "!"}</span>
      <div>
        <h3>${escapeHtml(result.summary)}</h3>
        ${result.detail ? `<p>${escapeHtml(result.detail)}</p>` : ""}
      </div>
      <span class="result-state">${escapeHtml(sentence(result.state))}</span>
    `;
    list.append(item);
  }
}

async function createSupportBundle(): Promise<void> {
  const button = element<HTMLButtonElement>("#support-bundle-button");
  button.disabled = true;
  button.textContent = "Collecting…";
  try {
    const result = await api.createSupportBundle();
    const container = element("#support-bundle-result");
    const heading = document.createElement("h3");
    heading.textContent = result.file;
    const detail = document.createElement("p");
    detail.textContent = `${
      formatBytes(result.size)
    } · SHA-256 ${result.sha256.slice(0, 12)}… · opened in file browser`;
    container.replaceChildren(heading, detail);
    showNotice("Support bundle created.", "success");
  } catch (error) {
    showNotice(message(error, "Support bundle could not be created."), "error");
  } finally {
    button.disabled = false;
    button.textContent = "Create bundle";
  }
}

function renderSupportAvailability(installed: boolean): void {
  const button = element<HTMLButtonElement>("#support-bundle-button");
  button.disabled = !installed;
  const container = element("#support-bundle-result");
  if (!installed) {
    const state = emptyState(
      "Enrollment required",
      "Enroll this Device before collecting installed-service support evidence.",
    );
    container.replaceChildren(...state.childNodes);
    container.dataset.state = "unavailable";
  } else if (container.dataset.state === "unavailable") {
    const state = emptyState(
      "No bundle created in this session",
      "The finished artifact opens in your operating-system file browser.",
    );
    container.replaceChildren(...state.childNodes);
    delete container.dataset.state;
  }
}

async function loadNotifications(announce = false): Promise<void> {
  const button = element<HTMLButtonElement>("#notifications-refresh");
  button.disabled = true;
  try {
    renderNotifications(await api.notifications());
    if (announce) showNotice("Local notification history refreshed.", "success");
  } catch (error) {
    showNotice(
      message(error, "Local notification history could not be read."),
      "error",
    );
  } finally {
    button.disabled = false;
  }
}

function renderNotifications(events: LocalNotificationEvent[]): void {
  const list = element("#notification-list");
  list.replaceChildren();
  if (!events.length) {
    list.append(emptyState(
      "No local notifications",
      "Routine heartbeats and successful background work do not create alerts.",
    ));
    return;
  }
  for (const event of events) {
    const item = document.createElement("article");
    item.className = "result-row notification-row";
    item.innerHTML = `
      <span class="result-mark ${escapeHtml(event.severity)}" aria-hidden="true">!</span>
      <div>
        <h3>${escapeHtml(event.title)}</h3>
        <p>${escapeHtml(event.body)}</p>
      </div>
      <span class="result-state">${escapeHtml(localDateTime(event.observedAt))}</span>
    `;
    list.append(item);
  }
}

async function loadLogs(): Promise<void> {
  const button = element<HTMLButtonElement>("#logs-button");
  const select = element<HTMLSelectElement>("#log-component");
  const component = select.value as DesktopLogComponent | "";
  button.disabled = true;
  button.textContent = "Loading…";
  try {
    renderLogs(await api.logs(component || undefined));
  } catch (error) {
    showNotice(message(error, "Faultline logs could not be read."), "error");
  } finally {
    button.disabled = false;
    button.textContent = "Load logs";
  }
}

function renderLogs(logs: LocalLogExcerpt[]): void {
  const list = element("#log-list");
  list.replaceChildren();
  if (!logs.length) {
    list.append(emptyState(
      "No matching log files",
      "This component has not written a local file, or its managed log has not been created yet.",
    ));
    return;
  }
  for (const log of logs) {
    const article = document.createElement("article");
    article.className = "log-entry";
    const header = document.createElement("header");
    header.innerHTML = `
      <div><strong>${escapeHtml(sentence(log.component))}</strong><span>${escapeHtml(log.file)}</span></div>
      ${log.truncated ? '<span class="status-pill warning">Tail only</span>' : ""}
    `;
    const pre = document.createElement("pre");
    pre.textContent = log.content;
    article.append(header, pre);
    list.append(article);
  }
}

function showView(view: View): void {
  for (const name of views) {
    element(`#${name}-view`).hidden = name !== view;
  }
  for (const button of elements(".nav-button")) {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "page" : "false");
  }
  text("#page-title", sentence(view));
  if (view === "diagnostics") void loadNotifications();
}

function initializeTheme(): void {
  const stored = localStorage.getItem("faultline-theme");
  const theme = stored === "light" || stored === "dark" ? stored : "system";
  applyTheme(theme);
}

function cycleTheme(): void {
  const current = document.documentElement.dataset.theme ?? "system";
  const next = current === "system" ? "dark" : current === "dark" ? "light" : "system";
  localStorage.setItem("faultline-theme", next);
  applyTheme(next);
}

function applyTheme(theme: string): void {
  document.documentElement.dataset.theme = theme;
  text("#theme-button", `Theme: ${theme}`);
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / 1024 / 1024).toFixed(1)} MiB`;
}

function localDateTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function trapOverlayFocus(event: KeyboardEvent): void {
  const enrollment = element("#enrollment-dialog");
  const overlay = maintenanceUi.visible()
    ? maintenanceUi.overlay()
    : !enrollment.hidden
      ? enrollment
      : element("#endpoint-drawer");
  if (overlay.hidden) return;
  const focusable = [...overlay.querySelectorAll<HTMLElement>(
    "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
  )];
  if (!focusable.length) return;
  const first = focusable[0]!;
  const last = focusable.at(-1)!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

async function runAction(progress: string, action: () => Promise<void>): Promise<void> {
  showNotice(progress, "neutral");
  try {
    await action();
    showNotice("Hub opened in your default browser.", "success");
  } catch (error) {
    showNotice(message(error, "The Hub could not be opened."), "error");
  }
}

function showNotice(value: string, tone: "neutral" | "success" | "error"): void {
  const notice = element("#notice");
  notice.hidden = false;
  notice.className = `notice ${tone}`;
  notice.textContent = value;
  window.setTimeout(() => {
    if (notice.textContent === value) notice.hidden = true;
  }, 5_000);
}

function setPill(value: string, tone: string): void {
  const pill = element("#connection-pill");
  pill.className = `status-pill ${tone}`;
  pill.textContent = value;
}

function emptyState(title: string, detail: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "empty-state";
  node.innerHTML = `<h3>${escapeHtml(title)}</h3><p>${escapeHtml(detail)}</p>`;
  return node;
}

function platformLabel(value: DesktopStatus): string {
  if (!value.installed) return value.platform;
  return `${value.status.platform.os} ${value.status.platform.architecture}`;
}

function connectionTone(value: string): string {
  if (value === "online") return "success";
  if (value === "degraded" || value === "connecting") return "warning";
  return "danger";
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

function isView(value: string | undefined): value is View {
  return views.includes(value as View);
}
