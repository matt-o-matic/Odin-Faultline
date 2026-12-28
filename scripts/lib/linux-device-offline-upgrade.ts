export interface DockerCommandResult {
  exitCode: number;
  output: string;
  stdout: string;
}

export interface LinuxDeviceOfflineUpgradeOptions {
  container: string;
  deviceId: string;
  user: string;
  userId: string;
  userHome: string;
  initialVersion: string;
  version: string;
  installerPath: string;
  run(args: string[], ignoreFailure?: boolean): Promise<void>;
  capture(
    args: string[],
    ignoreFailure?: boolean,
  ): Promise<DockerCommandResult>;
}

export async function proveLinuxDeviceOfflineUpgrade(
  options: LinuxDeviceOfflineUpgradeOptions,
): Promise<void> {
  const installer = `${options.userHome}/faultline-upgrade.run`;
  await options.run([
    "cp",
    options.installerPath,
    `${options.container}:${installer}`,
  ]);
  await options.run([
    "exec",
    options.container,
    "chown",
    `${options.user}:${options.user}`,
    installer,
  ]);
  await options.run([
    "exec",
    options.container,
    "chmod",
    "0700",
    installer,
  ]);
  await emulateLegacyOwnerRecord(options);
  await emulateLegacyStatusDirectoryOwnership(options);
  const before = await identitySnapshot(options, options.initialVersion);
  if (before.deviceId !== options.deviceId
    || before.releaseVersion !== options.initialVersion) {
    throw new Error(
      "The installed Device snapshot did not match the initial release.",
    );
  }
  await replaceInstalledLifecycleRunners(options);
  await options.run([
    "exec",
    options.container,
    "systemctl",
    "stop",
    `user@${options.userId}.service`,
  ]);
  const stoppedUserManager = await options.capture([
    "exec",
    options.container,
    "systemctl",
    "is-active",
    `user@${options.userId}.service`,
  ], true);
  if (stoppedUserManager.exitCode === 0) {
    throw new Error("The WSL user-manager outage fixture did not stop.");
  }
  const unavailableUserBus = await options.capture([
    "exec",
    options.container,
    "runuser",
    "--user",
    options.user,
    "--",
    "env",
    `XDG_RUNTIME_DIR=/run/user/${options.userId}`,
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${options.userId}/bus`,
    "systemctl",
    "--user",
    "daemon-reload",
  ], true);
  if (unavailableUserBus.exitCode === 0
    || !/Failed to connect to bus/i.test(unavailableUserBus.output)) {
    throw new Error(
      "The WSL user-manager outage fixture did not reproduce the D-Bus failure.",
    );
  }
  await options.run([
    "exec",
    options.container,
    "systemctl",
    "stop",
    "faultline-e2e-broker-proxy.service",
  ]);
  try {
    const upgraded = await options.capture([
      "exec",
      ...userDockerOptions(options),
      options.container,
      installer,
      "--upgrade",
    ], true);
    if (upgraded.exitCode !== 0
      || !upgraded.output.includes(
        `Faultline Device ${options.initialVersion} -> ${options.version} succeeded.`,
      )
      || /Pairing key:|Device name \[/.test(upgraded.output)) {
      throw new Error(
        `Offline signed Device upgrade failed or entered enrollment.\n${upgraded.output}`,
      );
    }
  } finally {
    await options.run([
      "exec",
      options.container,
      "systemctl",
      "start",
      "faultline-e2e-broker-proxy.service",
    ], true);
  }
  const after = await identitySnapshot(options, options.version);
  if (after.releaseVersion !== options.version) {
    throw new Error(
      `Offline upgrade retained release ${after.releaseVersion} instead of ${options.version}.`,
    );
  }
  if (JSON.stringify(identityProjection(after))
    !== JSON.stringify(identityProjection(before))) {
    throw new Error("Offline Device upgrade replaced protected identity state.");
  }
  if (after.endpoints.some((endpoint) =>
    !endpoint.installRoot.includes(`/releases/${options.version}`))) {
    throw new Error(
      "Offline Device upgrade did not switch every endpoint release root.",
    );
  }
  await options.run([
    "exec",
    options.container,
    "systemctl",
    "is-active",
    "faultline-intake.service",
  ]);
  await options.run([
    "exec",
    options.container,
    "systemctl",
    "is-active",
    `user@${options.userId}.service`,
  ]);
  await options.run([
    "exec",
    ...userDockerOptions(options),
    options.container,
    "systemctl",
    "--user",
    "is-active",
    "faultline-developer.service",
  ]);
  const link = await options.capture([
    "exec",
    ...userDockerOptions(options),
    options.container,
    "readlink",
    `${options.userHome}/.local/bin/faultline`,
  ]);
  if (!link.stdout.trim().includes(
    `/releases/${options.version}/bin/faultline`,
  )) {
    throw new Error("Offline Device upgrade did not activate the new manager.");
  }
}

async function replaceInstalledLifecycleRunners(
  options: LinuxDeviceOfflineUpgradeOptions,
): Promise<void> {
  const runtime =
    `/opt/faultline/releases/${options.initialVersion}/runtime/machine/node`;
  const paths = [
    `/opt/faultline/releases/${options.initialVersion}/bin/machine/lifecycle-runner.js`,
    `${options.userHome}/.local/share/faultline/app/releases/${options.initialVersion}/bin/user/lifecycle-runner.js`,
  ];
  const script = [
    "const fs=require('node:fs');",
    `for(const path of ${JSON.stringify(paths)}){`,
    "fs.writeFileSync(path,\"throw new Error('The stale installed lifecycle runner was executed.');\\n\");",
    "}",
  ].join("");
  await options.run([
    "exec",
    options.container,
    runtime,
    "-e",
    script,
  ]);
}

async function emulateLegacyStatusDirectoryOwnership(
  options: LinuxDeviceOfflineUpgradeOptions,
): Promise<void> {
  const statusRoot = `${options.userHome}/.local/share/faultline/data`;
  await options.run([
    "exec",
    options.container,
    "rm",
    "-f",
    `${statusRoot}/status.json.release.json`,
  ]);
  await options.run([
    "exec",
    options.container,
    "chown",
    "root:root",
    statusRoot,
  ]);
  await options.run([
    "exec",
    options.container,
    "chmod",
    "0777",
    statusRoot,
  ]);
}

async function emulateLegacyOwnerRecord(
  options: LinuxDeviceOfflineUpgradeOptions,
): Promise<void> {
  const runtime =
    `/opt/faultline/releases/${options.initialVersion}/runtime/machine/node`;
  const records = [
    `${options.userHome}/.config/faultline/installation.json`,
    "/etc/faultline/installation.json",
  ];
  const script = [
    "const fs=require('node:fs');",
    `for(const path of ${JSON.stringify(records)}){`,
    "const record=JSON.parse(fs.readFileSync(path,'utf8'));",
    "for(const endpoint of record.endpoints){",
    "if(endpoint.role==='developer')delete endpoint.owningUserId;",
    "}",
    "fs.writeFileSync(path,JSON.stringify(record,null,2)+'\\n',{mode:0o600});",
    "}",
  ].join("");
  await options.run([
    "exec",
    options.container,
    runtime,
    "-e",
    script,
  ]);
}

async function identitySnapshot(
  options: LinuxDeviceOfflineUpgradeOptions,
  releaseVersion: string,
): Promise<InstalledIdentitySnapshot> {
  const runtime =
    `/opt/faultline/releases/${releaseVersion}/runtime/machine/node`;
  const record = `${options.userHome}/.config/faultline/installation.json`;
  const script = [
    "const fs=require('node:fs');",
    "const path=require('node:path');",
    "const crypto=require('node:crypto');",
    "const digestFile=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');",
    "const digestTree=root=>{const files=[];const visit=p=>{for(const name of fs.readdirSync(p).sort()){const value=path.join(p,name);const stat=fs.lstatSync(value);if(stat.isSymbolicLink())throw new Error('identity tree contains a link');if(stat.isDirectory())visit(value);else if(stat.isFile())files.push([path.relative(root,value),digestFile(value)]);}};visit(root);return crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');};",
    `const record=JSON.parse(fs.readFileSync(${JSON.stringify(record)},'utf8'));`,
    "const endpoints=record.endpoints.map(endpoint=>({endpointId:endpoint.endpointId,role:endpoint.role,identityPath:endpoint.identityPath,platformCryptoRoot:endpoint.platformCryptoRoot,identitySha256:digestFile(endpoint.identityPath),platformCryptoSha256:digestTree(endpoint.platformCryptoRoot),installRoot:endpoint.installRoot})).sort((a,b)=>a.role.localeCompare(b.role));",
    "process.stdout.write(JSON.stringify({deviceId:record.deviceId,organizationId:record.organizationId,installationOwnershipId:record.installationOwnershipId,bindingKeyId:record.bindingKeyId,machineCommitment:record.machineCommitment,releaseVersion:record.releaseVersion,deviceCryptoSha256:digestTree(record.deviceCryptoRoot),endpoints}));",
  ].join("");
  const result = await options.capture([
    "exec",
    options.container,
    runtime,
    "-e",
    script,
  ]);
  return JSON.parse(result.stdout) as InstalledIdentitySnapshot;
}

function userDockerOptions(
  options: LinuxDeviceOfflineUpgradeOptions,
): string[] {
  return [
    "--user",
    options.user,
    "--env",
    `HOME=${options.userHome}`,
    "--env",
    `XDG_RUNTIME_DIR=/run/user/${options.userId}`,
    "--env",
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${options.userId}/bus`,
  ];
}

function identityProjection(snapshot: InstalledIdentitySnapshot): unknown {
  return {
    deviceId: snapshot.deviceId,
    organizationId: snapshot.organizationId,
    installationOwnershipId: snapshot.installationOwnershipId,
    bindingKeyId: snapshot.bindingKeyId,
    machineCommitment: snapshot.machineCommitment,
    deviceCryptoSha256: snapshot.deviceCryptoSha256,
    endpoints: snapshot.endpoints.map((endpoint) => ({
      endpointId: endpoint.endpointId,
      role: endpoint.role,
      identityPath: endpoint.identityPath,
      platformCryptoRoot: endpoint.platformCryptoRoot,
      identitySha256: endpoint.identitySha256,
      platformCryptoSha256: endpoint.platformCryptoSha256,
    })),
  };
}

interface InstalledIdentitySnapshot {
  deviceId: string;
  organizationId?: string;
  installationOwnershipId?: string;
  bindingKeyId?: string;
  machineCommitment?: string;
  releaseVersion: string;
  deviceCryptoSha256: string;
  endpoints: Array<{
    endpointId: string;
    role: string;
    identityPath: string;
    platformCryptoRoot: string;
    identitySha256: string;
    platformCryptoSha256: string;
    installRoot: string;
  }>;
}
