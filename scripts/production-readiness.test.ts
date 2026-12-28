import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("production readiness gates", () => {
  it("fails a production preflight safely when TLS is weakened", async () => {
    const secret = "readiness-secret-that-must-not-appear";
    const result = await run(["--json"], {
      NODE_ENV: "production",
      DATABASE_URL_FILE: "/run/secrets/faultline-database-url",
      FAULTLINE_COMPATIBILITY_MODE: "false",
      FAULTLINE_PUBLIC_URL: "https://faultline.example.test",
      FAULTLINE_OIDC_ISSUER:
        "https://identity.example.test/realms/faultline",
      FAULTLINE_OIDC_CLIENT_ID: "faultline-portal",
      FAULTLINE_OIDC_REDIRECT_URI:
        "https://faultline.example.test/api/auth/oidc/callback",
      FAULTLINE_SESSION_SECRET: secret,
      FAULTLINE_PAIRING_DISPLAY_SECRET: "configured",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("tls.validation-disabled");
    expect(result.output).not.toContain(secret);
  });

  it("blocks demo seeding before reading local control credentials", async () => {
    const result = await runScript("scripts/seed.ts", [], {
      NODE_ENV: "production",
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Demo seed data is disabled in production");
    expect(result.output).not.toContain("internal-token");
  });

  it("blocks the one-step installer before reading release material", async () => {
    const token = "one-step-production-token-never-log";
    const result = await runScript("scripts/install-agent.ts", [
      "--type", "developer",
      "--version", "1.0.0",
      "--broker-url", "https://faultline.example.test",
      "--release-endpoint", "https://faultline.example.test/releases",
      "--public-key-file", "missing-production-key.pem",
    ], {
      NODE_ENV: "production",
      FAULTLINE_COMPATIBILITY_MODE: "true",
      FAULTLINE_ENROLLMENT_TOKEN: token,
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(
      "only in explicit non-production compatibility mode",
    );
    expect(result.output).not.toContain(token);
    expect(result.output).not.toContain("ENOENT");
  });
});

async function run(
  arguments_: string[],
  overrides: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; output: string }> {
  return runScript(
    "scripts/verify-production-readiness.ts",
    arguments_,
    overrides,
  );
}

async function runScript(
  script: string,
  arguments_: string[],
  overrides: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; output: string }> {
  const environment = {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    ...overrides,
  };
  const child = spawn(
    process.execPath,
    [
      resolve("node_modules/tsx/dist/cli.mjs"),
      resolve(script),
      ...arguments_,
    ],
    {
      cwd: resolve("."),
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  return { exitCode, output };
}
