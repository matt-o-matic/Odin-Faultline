import { createHash, createPrivateKey, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import * as tar from "tar";
import { AgentReleaseManifestSchema, CONTRACT_VERSION, releaseManifestPayload, type AgentType } from "@faultline/contracts";

const execute = promisify(execFile);
const [agentType, platform, architecture, version] = process.argv.slice(2);
if (!agentType || !["monitor", "developer"].includes(agentType) || !platform || !["windows", "linux", "macos"].includes(platform) || !architecture || !version) {
  throw new Error("Usage: tsx scripts/build-agent-release.ts <monitor|developer> <windows|linux|macos> <architecture> <version>");
}
const nativePlatform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
if (platform !== nativePlatform || architecture !== process.arch) {
  throw new Error(`Agent releases must be built on their target runtime. This runner is ${nativePlatform}/${process.arch}, not ${platform}/${architecture}.`);
}
const privateKeyValue = process.env.FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY;
if (!privateKeyValue) throw new Error("FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY is required in the release build environment.");
const baseUrl = process.env.FAULTLINE_RELEASE_BASE_URL;
if (!baseUrl) throw new Error("FAULTLINE_RELEASE_BASE_URL is required.");
const service = agentType === "monitor" ? "monitor-agent" : "developer-agent";
const source = resolve(`services/${service}/dist/index.js`);
const targetDirectory = resolve(process.env.FAULTLINE_RELEASE_OUTPUT ?? "data/releases", agentType, platform, architecture, version);
const staging = await mkdtemp(join(tmpdir(), `faultline-${agentType}-${version}-`));

try {
  await mkdir(targetDirectory, { recursive: true });
  await copyFile(source, resolve(staging, "agent.js"));
  await copyFile(resolve("services/agent-host/dist/index.js"), resolve(staging, "agent-host.js"));
  const serviceWrapper = process.env.FAULTLINE_WINSW_BINARY?.trim();
  if (platform === "windows") {
    if (!serviceWrapper) throw new Error("FAULTLINE_WINSW_BINARY is required for Windows release packaging.");
    await copyFile(resolve(serviceWrapper), resolve(staging, "service-wrapper.exe"));
  }
  const dependencies = await exactRuntimeDependencies(service, agentType as AgentType);
  await writeFile(resolve(staging, "package.json"), `${JSON.stringify({
    name: `faultline-${agentType}-agent-release`,
    version,
    private: true,
    type: "module",
    engines: { node: ">=22" },
    dependencies,
  }, null, 2)}\n`, "utf8");
  const npmCli = process.env.npm_execpath;
  const npmCommand = npmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
  const npmArguments = [...(npmCli ? [npmCli] : []), "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
  await execute(npmCommand, npmArguments, {
    cwd: staging,
    timeout: 10 * 60_000,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });

  const artifact = resolve(targetDirectory, "agent.tgz");
  await tar.c({
    cwd: staging,
    file: artifact,
    gzip: true,
    portable: true,
    noMtime: true,
  }, ["agent.js", "agent-host.js", ...(platform === "windows" ? ["service-wrapper.exe"] : []), "package.json", "package-lock.json", "node_modules"]);
  const content = await readFile(artifact);
  const unsigned = {
    schemaVersion: 1 as const,
    version,
    agentType: agentType as AgentType,
    platform: platform as "windows" | "linux" | "macos",
    architecture,
    artifactUrl: `${baseUrl.replace(/\/$/, "")}/releases/${agentType}/${platform}/${architecture}/${version}/agent.tgz`,
    sha256: createHash("sha256").update(content).digest("hex"),
    minimumBrokerContractVersion: CONTRACT_VERSION,
    rollback: { strategy: "previous-installed" as const, healthTimeoutSeconds: 60 },
    signedAt: new Date().toISOString(),
    signature: "placeholder-signature-value-that-is-long-enough",
  };
  const manifest = AgentReleaseManifestSchema.parse({
    ...unsigned,
    signature: sign(null, Buffer.from(releaseManifestPayload(unsigned)), createPrivateKey(privateKeyValue)).toString("base64url"),
  });
  await writeFile(resolve(targetDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  await execute(npmCommand, [
    ...(npmCli ? [npmCli] : []),
    "exec", "--", "esbuild", "scripts/install-agent.ts",
    "--bundle", "--platform=node", "--format=esm", "--target=node22",
    `--outfile=${resolve(targetDirectory, "install-agent.js")}`,
  ], { cwd: resolve("."), timeout: 2 * 60_000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  process.stdout.write(`${targetDirectory}\n`);
} finally {
  await rm(staging, { recursive: true, force: true });
}

async function exactRuntimeDependencies(serviceName: string, type: AgentType): Promise<Record<string, string>> {
  const [servicePackage, runtimePackage, lock] = await Promise.all([
    readFile(resolve(`services/${serviceName}/package.json`), "utf8").then(JSON.parse) as Promise<{ dependencies?: Record<string, string> }>,
    readFile(resolve("packages/agent-runtime/package.json"), "utf8").then(JSON.parse) as Promise<{ dependencies?: Record<string, string> }>,
    readFile(resolve("package-lock.json"), "utf8").then(JSON.parse) as Promise<{ packages?: Record<string, { version?: string }> }>,
  ]);
  const requested = [...Object.keys(servicePackage.dependencies ?? {}), ...Object.keys(runtimePackage.dependencies ?? {})]
    .filter((name) => !name.startsWith("@faultline/") && (name !== "@primno/dpapi" || platform === "windows"));
  // The shared runtime is bundled into agent.js, but its native Windows
  // credential-store adapter must remain a normal package so node-gyp-build can
  // locate the platform prebuild relative to package metadata.
  const exact: Record<string, string> = {};
  for (const name of [...new Set(requested)].sort()) {
    const installed = lock.packages?.[`node_modules/${name}`]?.version;
    if (!installed) throw new Error(`Cannot resolve installed version for ${name}. Run npm install before building a release.`);
    exact[name] = installed;
  }
  if (type === "monitor" && !exact["@azure/identity"]) throw new Error("Monitor release is missing its Application Insights authentication adapter.");
  return exact;
}
