import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";

let fixtureRoot: string;
let brokerEntrypoint: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "faultline-production-broker-"));
  brokerEntrypoint = join(fixtureRoot, "broker.mjs");
  await symlink(resolve("node_modules"), join(fixtureRoot, "node_modules"), "junction");
  await build({
    entryPoints: [resolve("services/broker/src/index.ts")],
    outfile: brokerEntrypoint,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["fastify", "@fastify/*", "@aws-sdk/*", "pg", "re2-wasm", "mailparser"],
    logLevel: "silent",
  });
});

afterAll(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});
const sessionSecret =
  "production-process-session-secret-never-log";
const databasePassword =
  "production-process-database-password-never-log";
const releaseSigningSecret =
  "production-release-key-never-log";

describe("production identity startup boundary", () => {
  it.each([
    {
      label: "missing OIDC issuer",
      overrides: { FAULTLINE_OIDC_ISSUER: undefined },
      expected: "FAULTLINE_OIDC_ISSUER is required in production",
    },
    {
      label: "release signing key in broker runtime",
      overrides: {
        FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY:
          releaseSigningSecret,
      },
      expected: "release.signing-key-on-broker",
    },
  ])("fails before binding for $label", async ({
    overrides,
    expected,
  }) => {
    const result = await runBroker(overrides);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(expected);
    expect(result.output).not.toContain(sessionSecret);
    expect(result.output).not.toContain(databasePassword);
    expect(result.output).not.toContain(releaseSigningSecret);
    expect(result.output).not.toContain("faultline_session=");
  });
});

async function runBroker(
  overrides: Record<string, string | undefined>,
): Promise<{ exitCode: number; output: string }> {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL:
      `postgresql://faultline:${databasePassword}@127.0.0.1:1/faultline`,
    FAULTLINE_COMPATIBILITY_MODE: "false",
    FAULTLINE_OIDC_ISSUER:
      "https://identity.example.test/realms/faultline",
    FAULTLINE_OIDC_CLIENT_ID: "faultline-portal",
    FAULTLINE_OIDC_REDIRECT_URI:
      "https://faultline.example.test/api/auth/oidc/callback",
    FAULTLINE_PUBLIC_URL: "https://faultline.example.test",
    FAULTLINE_SESSION_SECRET: sessionSecret,
    FAULTLINE_PAIRING_DISPLAY_SECRET:
      "production-process-pairing-secret-never-log",
  };
  for (const name of [
    "DATABASE_URL_FILE",
    "FAULTLINE_OIDC_ISSUER_FILE",
    "FAULTLINE_OIDC_CLIENT_ID_FILE",
    "FAULTLINE_OIDC_REDIRECT_URI_FILE",
    "FAULTLINE_PUBLIC_URL_FILE",
    "FAULTLINE_SESSION_SECRET_FILE",
    "FAULTLINE_PAIRING_DISPLAY_SECRET_FILE",
    "FAULTLINE_DATA_FILE",
    "FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY",
    "NODE_TLS_REJECT_UNAUTHORIZED",
  ]) {
    delete environment[name];
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete environment[name];
    else environment[name] = value;
  }
  const child = spawn(
    process.execPath,
    [brokerEntrypoint],
    {
      cwd: resolve("."),
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output = boundedAppend(output, chunk.toString());
  });
  child.stderr.on("data", (chunk) => {
    output = boundedAppend(output, chunk.toString());
  });
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Production broker startup did not fail closed."));
    }, 20_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolveExit(code ?? 1);
    });
  });
  return { exitCode, output };
}

function boundedAppend(current: string, addition: string): string {
  return `${current}${addition}`.slice(-32_000);
}
