import { execFile, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const directories: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
const healthServers: Array<ReturnType<typeof createHttpServer>> = [];

afterEach(async () => {
  await Promise.all(children.splice(0).map(stopTestProcessTree));
  await Promise.all(healthServers.splice(0).map(closeHealthServer));
  await Promise.all(directories.splice(0).map(removeTestDirectory));
});

describe("agent update supervisor", () => {
  it("captures child output in a bounded redacted component log", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0", `
      process.stdout.write("Developer ready\\n");
      process.stderr.write("Authorization: Bearer secret-agent-token\\n");
      const keepAlive = setInterval(() => {}, 1_000);
      const stop = () => { clearInterval(keepAlive); process.exit(0); };
      process.once("SIGTERM", stop); process.once("SIGINT", stop);
    `);
    await writeFile(join(root, "current.json"), JSON.stringify({
      schemaVersion: 1,
      version: "0.1.0",
      directory: join(root, "versions", "0.1.0"),
      promotedAt: new Date().toISOString(),
    }));

    const host = startHost(root, port);
    await waitUntil(async () =>
      (await readFile(join(root, "developer.log"), "utf8"))
        .includes("Developer ready"));
    await stopTestProcessTree(host);
    const log = await readFile(join(root, "developer.log"), "utf8");

    expect(log).toContain("Developer ready");
    expect(log).toContain("[redacted]");
    expect(log).not.toContain("secret-agent-token");
  }, 45_000);

  it("restarts an active child after an unexpected exit", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0", `
      require("node:fs").writeFileSync(
        require("node:path").join(process.env.FAULTLINE_PROJECT_ROOT, "agent.pid"),
        String(process.pid),
      );
      setInterval(() => {}, 1_000);
    `);
    await writeFile(join(root, "current.json"), JSON.stringify({
      schemaVersion: 1,
      version: "0.1.0",
      directory: join(root, "versions", "0.1.0"),
      promotedAt: new Date().toISOString(),
    }));

    const host = startHost(root, port);
    await waitUntil(async () => readFile(join(root, "agent.pid"), "utf8")
      .then(() => true)
      .catch(() => false));
    const firstPid = Number(await readFile(join(root, "agent.pid"), "utf8"));
    process.kill(firstPid, "SIGKILL");

    await waitUntil(async () => {
      const nextPid = Number(await readFile(join(root, "agent.pid"), "utf8"));
      return nextPid !== firstPid;
    });
    const nextPid = Number(await readFile(join(root, "agent.pid"), "utf8"));

    expect(host.exitCode).toBeNull();
    expect(() => process.kill(nextPid, 0)).not.toThrow();
    await stopTestProcessTree(host);
  }, 45_000);

  it("promotes an interrupted pending update only after the candidate becomes healthy", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0");
    const candidate = await writeRelease(root, "0.2.0");
    await writeFile(join(root, "current.json"), JSON.stringify({ schemaVersion: 1, version: "0.1.0", directory: join(root, "versions", "0.1.0"), promotedAt: new Date().toISOString() }));
    await writeFile(join(root, "pending-update.json"), JSON.stringify({ schemaVersion: 1, agentType: "developer", previousVersion: "0.1.0", requestedVersion: "0.2.0", candidateDirectory: candidate, healthTimeoutMs: 60_000, requestedAt: new Date().toISOString() }));

    const host = startHost(root, port);
    await waitUntil(async () => {
      const current = JSON.parse(
        await readFile(join(root, "current.json"), "utf8"),
      );
      const status = JSON.parse(
        await readFile(join(root, "update-status.json"), "utf8"),
      );
      return current.version === "0.2.0" && status.state === "healthy";
    });
    expect(JSON.parse(await readFile(join(root, "update-status.json"), "utf8"))).toMatchObject({ version: "0.2.0", state: "healthy" });
    await expect(readFile(join(root, "pending-update.json"), "utf8")).rejects.toThrow();
    await stopTestProcessTree(host);
  }, 45_000);

  it("rejects path-escaping pending metadata without starting the candidate", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0");
    const escaped = await mkdtemp(join(tmpdir(), "faultline-untrusted-release-"));
    directories.push(escaped);
    await mkdir(escaped, { recursive: true });
    await writeFile(join(escaped, "agent.js"), "throw new Error('must not execute')", "utf8");
    await writeFile(join(root, "current.json"), JSON.stringify({ schemaVersion: 1, version: "0.1.0", directory: join(root, "versions", "0.1.0"), promotedAt: new Date().toISOString() }));
    await writeFile(join(root, "pending-update.json"), JSON.stringify({ schemaVersion: 1, agentType: "developer", previousVersion: "0.1.0", requestedVersion: "0.2.0", candidateDirectory: escaped, healthTimeoutMs: 10_000, requestedAt: new Date().toISOString() }));

    const host = startHost(root, port);
    await waitUntil(async () => JSON.parse(await readFile(join(root, "update-status.json"), "utf8")).state === "failed");
    expect(JSON.parse(await readFile(join(root, "current.json"), "utf8")).version).toBe("0.1.0");
    await expect(readFile(join(root, "pending-update.json"), "utf8")).rejects.toThrow();
    await stopTestProcessTree(host);
  }, 45_000);

  it("promotes a changed signed supervisor and exits for the platform service to restart it", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0");
    const candidate = await writeRelease(root, "0.2.0");
    await writeFile(join(root, "agent-host.js"), "// old supervisor\n", "utf8");
    await writeFile(join(candidate, "agent-host.js"), "// new supervisor\n", "utf8");
    await writeFile(join(root, "current.json"), JSON.stringify({ schemaVersion: 1, version: "0.1.0", directory: join(root, "versions", "0.1.0"), promotedAt: new Date().toISOString() }));
    await writeFile(join(root, "pending-update.json"), JSON.stringify({ schemaVersion: 1, agentType: "developer", previousVersion: "0.1.0", requestedVersion: "0.2.0", candidateDirectory: candidate, healthTimeoutMs: 60_000, requestedAt: new Date().toISOString() }));

    const host = startHost(root, port);
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      host.once("error", reject);
      host.once("exit", resolveExit);
    });
    expect(exitCode).toBe(75);
    expect(await readFile(join(root, "agent-host.js"), "utf8")).toBe("// new supervisor\n");
    expect(JSON.parse(await readFile(join(root, "current.json"), "utf8"))).toMatchObject({ version: "0.2.0" });
  }, 45_000);

  it("reaps an agent that ignores SIGTERM when the supervisor stops", async () => {
    const root = await installRoot();
    const port = await healthPort();
    await writeRelease(root, "0.1.0", `
      process.once("SIGTERM", () => {});
      require("node:fs").writeFileSync(
        require("node:path").join(process.env.FAULTLINE_PROJECT_ROOT, "agent.pid"),
        String(process.pid),
      );
      setInterval(() => {}, 1_000);
    `);
    await writeFile(join(root, "current.json"), JSON.stringify({
      schemaVersion: 1,
      version: "0.1.0",
      directory: join(root, "versions", "0.1.0"),
      promotedAt: new Date().toISOString(),
    }));

    const host = startHost(root, port);
    await waitUntil(async () => readFile(join(root, "agent.pid"), "utf8")
      .then(() => true)
      .catch(() => false));
    const agentPid = Number(await readFile(join(root, "agent.pid"), "utf8"));
    host.kill("SIGTERM");
    await waitForExit(host, 10_000);

    expect(() => process.kill(agentPid, 0)).toThrow();
  }, 45_000);
});

async function installRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-agent-host-"));
  directories.push(root);
  await mkdir(join(root, "data"), { recursive: true });
  return root;
}

async function stopTestProcessTree(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || !child.pid) return;
  const exited = new Promise<void>((resolveExit) =>
    child.once("exit", () => resolveExit()));
  if (process.platform === "win32") {
    await new Promise<void>((resolveKill) => {
      execFile(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true },
        () => resolveKill(),
      );
    });
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([
    exited,
    new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 5_000)),
  ]);
}

async function removeTestDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt === 9) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100 * (attempt + 1)));
    }
  }
}

async function writeRelease(
  root: string,
  version: string,
  source = `
    const keepAlive = setInterval(() => {}, 1_000);
    const stop = () => { clearInterval(keepAlive); process.exit(0); };
    process.once("SIGTERM", stop); process.once("SIGINT", stop);
  `,
): Promise<string> {
  const directory = join(root, "versions", version);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "agent.js"), source, "utf8");
  return directory;
}

function startHost(root: string, port: number) {
  const child = spawn(process.execPath, [
    "--import",
    "tsx",
    resolve("services/agent-host/src/index.ts"),
  ], {
    cwd: resolve("."),
    env: {
      ...process.env,
      FAULTLINE_AGENT_TYPE: "developer",
      FAULTLINE_AGENT_INSTALL_ROOT: root,
      FAULTLINE_PROJECT_ROOT: root,
      FAULTLINE_AGENT_HEALTH_URL: `http://127.0.0.1:${port}/health`,
      FAULTLINE_UPDATE_HEALTH_TIMEOUT_MS: "10000",
      FAULTLINE_AGENT_RESTART_DELAY_MS: "250",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function healthPort(): Promise<number> {
  const server = createHttpServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.setHeader("connection", "close");
    response.end(JSON.stringify({ service: "developer-agent" }));
  });
  healthServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Health test listener has no port.");
  return address.port;
}

async function closeHealthServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

async function waitUntil(probe: () => Promise<boolean>, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch { /* state has not been written yet */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error("Timed out waiting for the agent supervisor state transition.");
}

async function waitForExit(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<void> {
  if (child.exitCode !== null) return;
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error("Timed out waiting for the supervisor to exit.")), timeoutMs)),
  ]);
}
