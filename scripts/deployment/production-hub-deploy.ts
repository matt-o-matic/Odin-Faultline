import { spawn } from "node:child_process";
import type { DeploymentProfile } from "./deployment-profile.js";
import type { PreparedDeployment } from "./deploy-preflight.js";

const maximumOutputBytes = 16 * 1024 * 1024;

export async function activateProductionHub(
  profile: DeploymentProfile,
  deployment: PreparedDeployment,
): Promise<void> {
  assertExactDeployment(profile, deployment);
  await requireRemoteMarker(
    profile,
    [
      "sudo",
      "--non-interactive",
      "bash",
      `${profile.paths.releaseRoot}/${deployment.releaseId}`
        + "/deploy/ubuntu/configure-and-start.sh",
      "--profile",
      profile.id,
      "--release-id",
      deployment.releaseId,
      "--initial-admin-email",
      profile.initialAdministratorEmail,
    ],
    `Faultline release ${deployment.releaseId} is healthy on private loopback ports.`,
    45 * 60_000,
    "Faultline private runtime activation failed.",
  );
  await requireRemoteMarker(
    profile,
    [
      "sudo",
      "--non-interactive",
      "bash",
      `${profile.paths.releaseRoot}/${deployment.releaseId}`
        + "/deploy/ubuntu/bootstrap.sh",
      "--verify-tls",
      "--profile",
      profile.id,
    ],
    `Faultline TLS is healthy for ${profile.domain}.`,
    15 * 60_000,
    "Faultline public TLS verification failed.",
  );
  await verifyPublicHub(profile);
}

export async function verifyPublicHub(
  profile: DeploymentProfile,
): Promise<void> {
  const portal = await request(`${profile.publicOrigin}/health`);
  const portalBody = await portal.json() as Record<string, unknown>;
  if (portal.status !== 200
    || portalBody.service !== "portal-host"
    || portalBody.status !== "online") {
    throw new Error("The public portal health response is invalid.");
  }

  const session = await request(
    `${profile.publicOrigin}/api/auth/session`,
  );
  const sessionBody = await session.json() as Record<string, unknown>;
  if (session.status !== 200
    || sessionBody.state !== "login"
    || sessionBody.method !== "oidc") {
    throw new Error("The public portal is not using OIDC authentication.");
  }

  const discovery = await request(
    `${profile.publicOrigin}`
      + "/identity/realms/faultline/.well-known/openid-configuration",
  );
  const discoveryBody = await discovery.json() as Record<string, unknown>;
  const issuer = `${profile.publicOrigin}/identity/realms/faultline`;
  if (discovery.status !== 200 || discoveryBody.issuer !== issuer) {
    throw new Error("The public identity discovery response is invalid.");
  }

  const login = await request(
    `${profile.publicOrigin}/api/auth/oidc/start?returnTo=%2Fincidents`,
    { redirect: "manual" },
  );
  const location = login.headers.get("location") ?? "";
  if (
    ![302, 303].includes(login.status)
    || !location.startsWith(
      `${issuer}/protocol/openid-connect/auth?`,
    )
  ) {
    throw new Error("The public OIDC login redirect is invalid.");
  }

  const redirect = await request(
    `http://${profile.domain}/health`,
    { redirect: "manual" },
  );
  if (redirect.status !== 308
    || redirect.headers.get("location")
      !== `${profile.publicOrigin}/health`) {
    throw new Error("The public HTTP-to-HTTPS redirect is invalid.");
  }
}

function request(
  url: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(20_000),
    headers: {
      "user-agent": "faultline-production-verifier/1",
      ...options.headers,
    },
  });
}

async function requireRemoteMarker(
  profile: DeploymentProfile,
  remoteArguments: readonly string[],
  marker: string,
  timeoutMilliseconds: number,
  failure: string,
): Promise<void> {
  let finalExitCode = 1;
  let finalOutput = "";
  let finalErrorOutput = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await runSsh(
      profile,
      remoteArguments,
      timeoutMilliseconds,
    );
    finalExitCode = result.exitCode;
    finalOutput = result.stdout;
    finalErrorOutput = result.stderr;
    if (result.exitCode === 0 && result.stdout.includes(marker)) return;
    if (attempt < 2) await delay(2_000);
  }
  if (finalExitCode !== 0) {
    const diagnostic = safeRemoteDiagnostic(finalErrorOutput);
    throw new Error(
      `${failure} Remote exit code ${finalExitCode} after a safe retry.`
      + (diagnostic ? ` ${diagnostic}` : ""),
    );
  }
  if (!finalOutput.includes(marker)) {
    throw new Error(`${failure} The remote response was incomplete.`);
  }
}

function runSsh(
  profile: DeploymentProfile,
  remoteArguments: readonly string[],
  timeoutMilliseconds: number,
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const arguments_ = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "--",
    profile.ssh.target,
    ...remoteArguments,
  ];
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("ssh", arguments_, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    const timeout = setTimeout(() => {
      child.kill();
      rejectRun(new Error("Production Hub activation timed out."));
    }, timeoutMilliseconds);
    const append = (chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > maximumOutputBytes) {
        child.kill();
        clearTimeout(timeout);
        rejectRun(
          new Error("Production Hub activation output exceeded its limit."),
        );
        return;
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      append(chunk);
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      append(chunk);
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectRun(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolveRun({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function safeRemoteDiagnostic(stderr: string): string | undefined {
  return stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .findLast((line) =>
      line.startsWith("Faultline bootstrap refused:")
      || line.startsWith("Faultline runtime activation refused:"))
    ?.replace(/[\u0000-\u001f\u007f]/gu, "")
    .slice(0, 500);
}

function assertExactDeployment(
  profile: DeploymentProfile,
  deployment: PreparedDeployment,
): void {
  if (
    deployment.profileId !== profile.id
    || deployment.target !== profile.ssh.target
    || deployment.domain !== profile.domain
    || deployment.publicOrigin !== profile.publicOrigin
    || !/^[a-f0-9]{40}$/u.test(deployment.releaseId)
  ) {
    throw new Error(
      "Production activation requires the exact prepared Odin deployment.",
    );
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}
