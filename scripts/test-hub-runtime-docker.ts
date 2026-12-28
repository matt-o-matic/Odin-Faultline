import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(".");
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const project = `faultline-hub-runtime-${suffix}`;
const brokerImage = `faultline-hub-runtime-broker:${suffix}`;
const portalImage = `faultline-hub-runtime-portal:${suffix}`;
const postgresVolume = `faultline-hub-runtime-postgres-${suffix}`;
const brokerVolume = `faultline-hub-runtime-broker-${suffix}`;
const networks = [`${project}_backend`, `${project}_edge`];
const releaseId = "b".repeat(40);
const fixtureRoot = await mkdtemp(join(tmpdir(), `faultline-hub-${suffix}-`));
const composeFiles = [
  "--file", "deploy/ubuntu/compose.production.yml",
  "--file", "scripts/docker/hub-runtime.override.yml",
] as const;
const testEnvironment = {
  ...process.env,
  FAULTLINE_RELEASE_ID: releaseId,
  FAULTLINE_SERVICE_GID: "0",
  FAULTLINE_TEST_SUFFIX: suffix,
  FAULTLINE_TEST_SECRET_DIR: fixtureRoot.replaceAll("\\", "/"),
};

assertNames();

try {
  await writeFixtures();
  await compose(["config", "--quiet"]);
  await compose(["build", "broker", "portal"]);
  await compose(["up", "--detach"]);
  await waitForHealth();
  await verifyEndpoints();
  await verifyNoPublishedPorts();
  await writeDurabilityMarkers();
  await compose(["down"]);
  await compose(["up", "--detach", "--no-build"]);
  await waitForHealth();
  await verifyDurabilityMarkers();
  process.stdout.write(
    `Disposable production Hub runtime passed with exact suffix ${suffix}.\n`,
  );
} catch (error) {
  const diagnostics = await compose(
    ["logs", "--no-color", "--tail", "160", "identity"],
    true,
  );
  process.stderr.write(
    `Disposable identity diagnostics:\n${safeStatus(diagnostics.output)}\n`,
  );
  throw error;
} finally {
  await compose(["down", "--volumes", "--remove-orphans"], true);
  await capture("docker", ["image", "rm", "--force", brokerImage], true);
  await capture("docker", ["image", "rm", "--force", portalImage], true);
  await rm(fixtureRoot, { recursive: true, force: true });
  await assertRemoved();
}

async function writeFixtures(): Promise<void> {
  const password = "runtime-fixture-password";
  const files: Record<string, string> = {
    postgres_password: password,
    database_url:
      `postgresql://faultline:${password}@postgres:5432/faultline`,
    session_secret: "runtime-session-secret-with-at-least-32-characters",
    oidc_client_secret: "runtime-oidc-client-secret",
    pairing_display_secret:
      "runtime-pairing-display-secret-with-at-least-32-characters",
    email_classifier_api_key:
      "runtime-email-classifier-key-with-at-least-32-characters",
    email_credential_key:
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    gmail_oauth_client_secret: "",
    keycloak_bootstrap_password:
      "runtime-keycloak-bootstrap-password-at-least-32-characters",
    "keycloak-realm.json": JSON.stringify({
      realm: "faultline",
      enabled: true,
      clients: [{
        clientId: "faultline-portal",
        enabled: true,
        secret: "runtime-oidc-client-secret",
        publicClient: false,
        standardFlowEnabled: true,
        redirectUris: [
          "https://faultline.example.com/api/auth/oidc/callback",
        ],
      }],
    }),
  };
  for (const [name, value] of Object.entries(files)) {
    const path = join(fixtureRoot, name);
    await writeFile(path, `${value}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(path, 0o600);
  }
  const runtime = [
    `FAULTLINE_RELEASE_ID=${releaseId}`,
    "FAULTLINE_SERVICE_GID=0",
    "FAULTLINE_PUBLIC_URL=https://faultline.example.com",
    "FAULTLINE_OIDC_ISSUER=https://faultline.example.com/identity/realms/faultline",
    "FAULTLINE_OIDC_CLIENT_ID=faultline-portal",
    "FAULTLINE_OIDC_MOBILE_CLIENT_ID=faultline-mobile",
    "FAULTLINE_OIDC_REDIRECT_URI=https://faultline.example.com/api/auth/oidc/callback",
    "FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL=https://api.openai.com/v1/responses",
    "FAULTLINE_EMAIL_CLASSIFIER_MODEL=gpt-5.6-luna",
    "FAULTLINE_EMAIL_CLASSIFIER_REASONING_EFFORT=high",
    "FAULTLINE_EMAIL_OAUTH_REDIRECT_URI=https://faultline.example.com/settings?email_oauth=1",
    "",
  ].join("\n");
  const runtimePath = join(fixtureRoot, "runtime.env");
  await writeFile(runtimePath, runtime, { encoding: "utf8", mode: 0o600 });
  await chmod(runtimePath, 0o600);
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let last = "";
  while (Date.now() < deadline) {
    const result = await compose(["ps", "--format", "json"], true);
    last = result.output;
    if (result.exitCode === 0) {
      const services = parseComposeRows(result.output);
      if (
        ["postgres", "identity", "broker", "portal"].every(
          (service) => services.get(service) === "healthy",
        )
      ) {
        return;
      }
      if ([...services.values()].some((health) => health === "unhealthy")) {
        break;
      }
    }
    await delay(1_000);
  }
  throw new Error(
    `The production Hub did not become healthy: ${safeStatus(last)}.`,
  );
}

function parseComposeRows(output: string): Map<string, string> {
  const services = new Map<string, string>();
  try {
    const parsed = JSON.parse(output) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const value of rows) {
      const row = value as Record<string, unknown>;
      if (typeof row.Service === "string") {
        services.set(
          row.Service,
          typeof row.Health === "string" ? row.Health.toLowerCase() : "",
        );
      }
    }
    return services;
  } catch {
    // Older Compose versions emit one JSON object per line.
  }
  for (const line of output.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (typeof row.Service === "string") {
        services.set(
          row.Service,
          typeof row.Health === "string" ? row.Health.toLowerCase() : "",
        );
      }
    } catch {
      return new Map();
    }
  }
  return services;
}

async function verifyEndpoints(): Promise<void> {
  for (const [service, port] of [["broker", 9681], ["portal", 9680]] as const) {
    await compose([
      "exec", "--no-TTY", service,
      "node", "--input-type=module", "--eval",
      `const r=await fetch('http://127.0.0.1:${port}/health');if(!r.ok)process.exit(1)`,
    ]);
  }
  await compose([
    "exec", "--no-TTY", "identity",
    "/bin/bash", "-ec",
    "exec 3<>/dev/tcp/127.0.0.1/8080;"
      + "printf 'GET /identity/realms/faultline/.well-known/openid-configuration HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3;"
      + "grep -q '200 OK' <&3",
  ]);
}

async function verifyNoPublishedPorts(): Promise<void> {
  for (const service of ["identity", "broker", "portal"]) {
    const id = (await compose(["ps", "--quiet", service])).output.trim();
    if (!/^[a-f0-9]{12,64}$/u.test(id)) {
      throw new Error(`Cannot identify the disposable ${service} container.`);
    }
    const ports = await capture("docker", [
      "inspect", "--format", "{{json .NetworkSettings.Ports}}", id,
    ]);
    const parsed = JSON.parse(ports.output) as Record<string, unknown>;
    if (Object.values(parsed).some((binding) => binding !== null)) {
      throw new Error(`The disposable ${service} published a host port.`);
    }
  }
}

async function writeDurabilityMarkers(): Promise<void> {
  await compose([
    "exec", "--no-TTY", "postgres",
    "psql", "--username=faultline", "--dbname=faultline",
    "--set", "ON_ERROR_STOP=1",
    "--command",
    "CREATE TABLE faultline_runtime_probe (value text PRIMARY KEY);"
      + " INSERT INTO faultline_runtime_probe VALUES ('durable');",
  ]);
  await compose([
    "exec", "--no-TTY", "broker",
    "node", "--input-type=module", "--eval",
    "await import('node:fs/promises').then(f=>f.writeFile('/app/data/artifacts/runtime-probe','durable'))",
  ]);
}

async function verifyDurabilityMarkers(): Promise<void> {
  await compose([
    "exec", "--no-TTY", "postgres",
    "psql", "--username=faultline", "--dbname=faultline",
    "--tuples-only", "--no-align",
    "--command", "SELECT value FROM faultline_runtime_probe;",
  ], false, (output) => output.trim() === "durable");
  await compose([
    "exec", "--no-TTY", "broker",
    "node", "--input-type=module", "--eval",
    "const f=await import('node:fs/promises');if((await f.readFile('/app/data/artifacts/runtime-probe','utf8'))!=='durable')process.exit(1)",
  ]);
}

async function compose(
  arguments_: string[],
  ignoreFailure = false,
  validate?: (output: string) => boolean,
): Promise<{ exitCode: number; output: string }> {
  const result = await capture(
    "docker",
    ["compose", "--project-name", project, ...composeFiles, ...arguments_],
    ignoreFailure,
  );
  if (validate && !validate(result.output)) {
    throw new Error("A disposable durability assertion failed.");
  }
  return result;
}

async function capture(
  command: string,
  arguments_: string[],
  ignoreFailure = false,
): Promise<{ exitCode: number; output: string }> {
  let output = "";
  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn(command, arguments_, {
      cwd: root,
      env: testEnvironment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  if (exitCode !== 0 && !ignoreFailure) {
    process.stderr.write(safeStatus(output));
    throw new Error(`${command} ${arguments_[0] ?? ""} exited with ${exitCode}.`);
  }
  return { exitCode, output };
}

async function assertRemoved(): Promise<void> {
  const checks = await Promise.all([
    capture("docker", [
      "ps", "--all", "--filter", `label=com.docker.compose.project=${project}`,
      "--format", "{{.Names}}",
    ], true),
    capture("docker", [
      "volume", "ls", "--quiet", "--filter", `name=^${postgresVolume}$`,
    ], true),
    capture("docker", [
      "volume", "ls", "--quiet", "--filter", `name=^${brokerVolume}$`,
    ], true),
    ...networks.map((network) => capture(
      "docker", ["network", "inspect", network], true,
    )),
    capture("docker", ["images", brokerImage, "--quiet"], true),
    capture("docker", ["images", portalImage, "--quiet"], true),
  ]);
  if (
    checks[0]?.output.trim()
    || checks[1]?.output.trim()
    || checks[2]?.output.trim()
    || checks.slice(3).some(
      (result) => result.exitCode === 0 && result.output.trim(),
    )
  ) {
    throw new Error(`Disposable Hub runtime cleanup was incomplete for ${suffix}.`);
  }
}

function assertNames(): void {
  if (!/^[a-f0-9]{12}$/u.test(suffix)
    || !/^faultline-hub-runtime-[a-f0-9]{12}$/u.test(project)
    || !/^faultline-hub-runtime-(?:broker|portal):[a-f0-9]{12}$/u.test(
      brokerImage,
    )
    || !/^faultline-hub-runtime-(?:broker|portal):[a-f0-9]{12}$/u.test(
      portalImage,
    )) {
    throw new Error("Refusing unsafe disposable Hub runtime names.");
  }
}

function safeStatus(value: string): string {
  return value
    .replaceAll(fixtureRoot, "<fixture>")
    .replaceAll("\\", "/")
    .slice(-4_000);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
