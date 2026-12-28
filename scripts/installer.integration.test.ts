import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACT_VERSION } from "@faultline/contracts";

const execute = promisify(execFile);
const releaseDirectory = process.env.FAULTLINE_INSTALLER_SMOKE_RELEASE;
const publicKeyFile = process.env.FAULTLINE_INSTALLER_SMOKE_PUBLIC_KEY;
const agentType = process.env.FAULTLINE_INSTALLER_SMOKE_AGENT === "monitor" ? "monitor" : "developer";
const releaseVersion = process.env.FAULTLINE_INSTALLER_SMOKE_VERSION ?? "0.1.0-smoke";
const releasePlatform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

describe.skipIf(!releaseDirectory || !publicKeyFile)("signed agent installer", () => {
  const brokerUrl = "http://127.0.0.1:9686";
  const enrollmentToken = "installer-smoke-single-use-token-00000001";
  let root = "";
  let server: ReturnType<typeof createServer>;
  let enrollmentCount = 0;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "faultline-installer-"));
    server = createServer(async (request, response) => {
      const path = new URL(request.url ?? "/", brokerUrl).pathname;
      if (request.method === "POST" && path === "/api/agent-enrollment") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as any;
        expect(body.enrollmentToken).toBe(enrollmentToken);
        enrollmentCount += 1;
        const now = new Date().toISOString();
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ agent: {
          id: `${agentType === "developer" ? "dev" : "mon"}_installer_smoke`,
          organizationId: "org_installer_smoke",
          type: agentType,
          displayName: body.displayName,
          platform: body.platform,
          capabilities: body.capabilities,
          supportedContractVersions: [CONTRACT_VERSION],
          negotiatedContractVersion: CONTRACT_VERSION,
          status: "pending",
          enrolledAt: now,
        } }));
        return;
      }
      const file = path.endsWith("/manifest.json")
        ? resolve(releaseDirectory!, "manifest.json")
        : path.endsWith("/agent.tgz")
          ? resolve(releaseDirectory!, "agent.tgz")
          : undefined;
      if (!file) { response.writeHead(404).end(); return; }
      const metadata = await stat(file);
      response.writeHead(200, { "content-length": String(metadata.size), "content-type": file.endsWith(".json") ? "application/json" : "application/gzip" });
      createReadStream(file).pipe(response);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(9686, "127.0.0.1", resolveListen);
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  });

  it("verifies, stages, self-checks, enrolls, and promotes the packaged native agent", async () => {
    const installRoot = join(root, "install");
    const dataRoot = join(root, "data");
    const installer = resolve(releaseDirectory!, "install-agent.js");
    await execute(process.execPath, [installer,
      "--type", agentType,
      "--version", releaseVersion,
      "--broker-url", brokerUrl,
      "--release-endpoint", `${brokerUrl}/releases/${agentType}/${releasePlatform}/${process.arch}`,
      "--public-key-file", resolve(publicKeyFile!),
      "--install-root", installRoot,
      "--data-root", dataRoot,
    ], {
      env: {
        ...process.env,
        FAULTLINE_COMPATIBILITY_MODE: "true",
        FAULTLINE_ENROLLMENT_TOKEN: enrollmentToken,
      },
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });

    expect(enrollmentCount).toBe(1);
    const current = JSON.parse(await readFile(join(installRoot, "current.json"), "utf8")) as any;
    const identity = JSON.parse(await readFile(join(dataRoot, `${agentType}-identity.json`), "utf8")) as any;
    expect(current).toMatchObject({ schemaVersion: 1, version: releaseVersion });
    expect(identity.agent).toMatchObject({ id: `${agentType === "developer" ? "dev" : "mon"}_installer_smoke`, type: agentType, organizationId: "org_installer_smoke" });
    expect(identity.privateKey.kind).toBe(process.platform === "win32" ? "windows-dpapi" : expect.any(String));
    if (process.platform === "win32") {
      expect(identity.privateKey.scope).toBe(agentType === "monitor" ? "LocalMachine" : "CurrentUser");
    }
    expect(JSON.stringify(identity)).not.toContain('"d":"');
    await expect(stat(join(installRoot, "pending-update.json"))).rejects.toThrow();
  }, 120_000);
});
