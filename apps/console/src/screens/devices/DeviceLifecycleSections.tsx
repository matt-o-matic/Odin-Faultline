import type {
  DeviceLifecycleDetail,
  DeviceRole,
  EnrollmentStepName,
  EnrollmentTransactionSummary,
} from "@faultline/contracts";
import {
  Activity,
  CheckCircle2,
  Clock3,
  History,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import type { DeviceWithEndpoints } from "../../api.js";
import { Tooltip } from "../../components/overlays.js";
import {
  formatDate,
  HealthIndicator,
  humanize,
  StateBadge,
} from "../../components/ui.js";

export function DeviceLifecycleSections({
  device,
  detail,
  loading,
  error,
  onRefresh,
}: {
  device: DeviceWithEndpoints;
  detail?: DeviceLifecycleDetail;
  loading: boolean;
  error?: string;
  onRefresh(): void;
}) {
  const latestEnrollment = detail?.enrollments[0];
  const release = detail?.releaseState;
  return (
    <>
      <section className="detail-section">
        <header className="section-heading">
          <h3>Setup</h3>
          <Tooltip content="Refresh lifecycle"><button
            className="icon-button"
            aria-label="Refresh Device lifecycle"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button></Tooltip>
        </header>
        {loading && !detail ? (
          null
        ) : error && !detail ? (
          <div className="callout warning">
            <p><strong>Setup history unavailable.</strong> {error}</p>
          </div>
        ) : latestEnrollment ? (
          <EnrollmentProgress enrollment={latestEnrollment} />
        ) : (
          <p className="prose">No retained setup transaction is associated with this Device.</p>
        )}
        {error && detail && <p className="form-error" role="alert">{error}</p>}
      </section>

      <section className="detail-section">
        <h3>Release</h3>
        <div className="lifecycle-heading">
          <span>
            <strong>{release?.currentVersion ?? device.currentReleaseVersion}</strong>
            <small>Installed release</small>
          </span>
          <StateBadge state={release?.state ?? "current"} />
        </div>
        <dl className="metadata">
          <div><dt>Desired</dt><dd>{release?.desiredVersion ?? device.desiredReleaseVersion ?? "Current"}</dd></div>
          <div><dt>Previous</dt><dd>{release?.previousVersion ?? device.previousReleaseVersion ?? "None"}</dd></div>
          <div><dt>Rollout ring</dt><dd>{release?.rolloutRing ?? device.rolloutRing}</dd></div>
          <div><dt>Requested</dt><dd>{formatDate(release?.requestedAt)}</dd></div>
          <div><dt>Started</dt><dd>{formatDate(release?.startedAt)}</dd></div>
          <div><dt>Completed</dt><dd>{formatDate(release?.completedAt)}</dd></div>
        </dl>
        {release && Object.keys(release.componentHealth).length > 0 && (
          <div className="component-health" aria-label="Release component health">
            {Object.entries(release.componentHealth).map(([name, state]) => (
              <span key={name}>
                <HealthIndicator state={state} label={humanize(name)} />
                <small>{humanize(name)}</small>
              </span>
            ))}
          </div>
        )}
        {release?.failureDetail && (
          <div className="callout warning">
            <TriangleAlert size={16} aria-hidden="true" />
            <p><strong>Update failed.</strong> {release.failureDetail}</p>
          </div>
        )}
        {release?.rollbackDetail && (
          <div className="callout">
            <RotateCcw size={16} aria-hidden="true" />
            <p><strong>Rollback.</strong> {release.rollbackDetail}</p>
          </div>
        )}
      </section>

      {detail && detail.decommissions.length > 0 && (
        <section className="detail-section">
          <h3>Uninstall history</h3>
          <div className="lifecycle-list">
            {detail.decommissions.slice(0, 5).map((request) => (
              <article key={request.decommissionRequestId}>
                <History size={15} aria-hidden="true" />
                <span>
                  <strong>{request.endpointId ? "Service uninstall" : "Device uninstall"} · {humanize(request.mode)}</strong>
                  <small>{request.progress ?? request.failureDetail ?? `Requested by ${request.requestedBy}`}</small>
                  <time>{formatDate(request.updatedAt)}</time>
                </span>
                <StateBadge state={request.state} />
              </article>
            ))}
          </div>
        </section>
      )}

      {detail && detail.audits.length > 0 && (
        <section className="detail-section">
          <h3>Recent Device activity</h3>
          <div className="lifecycle-list">
            {detail.audits.slice(0, 8).map((audit) => (
              <article key={audit.id}>
                <Activity size={15} aria-hidden="true" />
                <span>
                  <strong>{humanize(audit.action)}</strong>
                  <small>{audit.reason ?? audit.actor}</small>
                  <time>{formatDate(audit.at)}</time>
                </span>
                <StateBadge state={audit.outcome} />
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function EnrollmentProgress({
  enrollment,
}: {
  enrollment: EnrollmentTransactionSummary;
}) {
  const steps = expectedSteps(enrollment.requestedRoles).map((step) =>
    enrollment.steps.find((candidate) => candidate.step === step) ?? {
      step,
      state: "pending" as const,
    });
  const completed = steps.filter((step) => step.state === "succeeded").length;
  return (
    <div className="enrollment-progress">
      <div className="lifecycle-heading">
        <span>
          <strong>{enrollment.proposedFriendlyName}</strong>
          <small>{formatRoles(enrollment.requestedRoles)} · {enrollment.platform.os} {enrollment.platform.architecture}</small>
        </span>
        <StateBadge state={enrollment.state} />
      </div>
      <progress
        max={steps.length}
        value={completed}
        aria-label={`${completed} of ${steps.length} setup steps completed`}
      />
      <ol>
        {steps.map((step) => {
          const Icon = step.state === "succeeded"
            ? CheckCircle2
            : step.state === "failed"
              ? XCircle
              : Clock3;
          return (
            <li key={step.step} className={`setup-step setup-step-${step.state}`}>
              <Icon size={15} aria-hidden="true" />
              <span>
                <strong>{humanize(step.step)}</strong>
                <small>
                  {step.failureDetail
                    ?? (step.completedAt ? formatDate(step.completedAt) : humanize(step.state))}
                </small>
              </span>
            </li>
          );
        })}
      </ol>
      <dl className="metadata">
        <div><dt>Installer</dt><dd>{enrollment.installerVersion}</dd></div>
        <div><dt>Assurance</dt><dd>{humanize(enrollment.assuranceProvider)}</dd></div>
        <div><dt>Started</dt><dd>{formatDate(enrollment.createdAt)}</dd></div>
        <div><dt>Completed</dt><dd>{formatDate(enrollment.completedAt)}</dd></div>
      </dl>
      {enrollment.failureDetail && (
        <div className="callout warning">
          <p>{enrollment.failureDetail}</p>
        </div>
      )}
    </div>
  );
}

function expectedSteps(roles: DeviceRole[]): EnrollmentStepName[] {
  return [
    "manager_installed",
    ...(roles.includes("developer") ? ["developer_installed" as const] : []),
    ...(roles.includes("intake") ? ["intake_installed" as const] : []),
    "supervision_configured",
    "health_verified",
  ];
}

function formatRoles(roles: DeviceRole[]): string {
  if (roles.length === 2) return "Developer + Intake";
  return roles[0] === "developer" ? "Developer" : "Intake";
}
