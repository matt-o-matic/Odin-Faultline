import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const root = resolve(".");
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const image = `faultline-hub-bootstrap-test:${suffix}`;
const mainContainer = `faultline-hub-bootstrap-main-${suffix}`;
const conflictContainer = `faultline-hub-bootstrap-conflict-${suffix}`;
const dnsContainer = `faultline-hub-bootstrap-dns-${suffix}`;
const releaseId = "a".repeat(40);
const profileArguments = ["--profile", "odin-production"] as const;

for (const name of [mainContainer, conflictContainer, dnsContainer]) {
  assertDisposableName(name);
}
if (!/^faultline-hub-bootstrap-test:[a-f0-9]{12}$/u.test(image)) {
  throw new Error(`Refusing unsafe disposable image name: ${image}.`);
}

try {
  await run("docker", [
    "build",
    "--file", "scripts/docker/hub-bootstrap.Dockerfile",
    "--tag", image,
    ".",
  ]);
  await startContainer(mainContainer);
  await runBootstrap(mainContainer);
  const first = await layoutSnapshot(mainContainer);
  await runBootstrap(mainContainer);
  const second = await layoutSnapshot(mainContainer);
  if (first !== second) {
    throw new Error("The Ubuntu Hub layout changed on its second application.");
  }
  await validateCompose(mainContainer);
  await validateApache(mainContainer);
  await validateNoApplicationListeners(mainContainer);

  await startContainer(conflictContainer);
  const profileRefused = await capture("docker", [
    "exec", conflictContainer,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--preflight-only", "--profile", "not-production",
  ], true);
  if (profileRefused.exitCode === 0
    || !profileRefused.output.includes("profile does not match")) {
    throw new Error("The host preflight accepted a different deployment profile.");
  }
  await run("docker", [
    "exec", conflictContainer,
    "test", "!", "-e", "/opt/faultline",
  ]);
  await run("docker", [
    "exec", "--detach", conflictContainer,
    "python3", "-c",
    [
      "import socket,time",
      "listener=socket.socket()",
      "listener.bind(('127.0.0.1',9680))",
      "listener.listen()",
      "time.sleep(60)",
    ].join(";"),
  ]);
  await run("docker", [
    "exec", conflictContainer,
    "bash", "-ceu",
    "for attempt in {1..20}; do ss -ltnH 'sport = :9680' | grep -q . && exit 0; sleep 0.1; done; exit 1",
  ]);
  const portRefused = await capture("docker", [
    "exec", conflictContainer,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--preflight-only", ...profileArguments,
  ], true);
  if (portRefused.exitCode === 0
    || !portRefused.output.includes("application port 9680 is already in use")) {
    throw new Error("The host preflight accepted a conflicting application port.");
  }
  await run("docker", ["restart", conflictContainer]);
  await run("docker", [
    "exec", conflictContainer,
    "test", "!", "-e", "/opt/faultline",
  ]);
  await run("docker", [
    "exec", conflictContainer,
    "bash", "-ceu",
    "mkdir /opt/faultline; printf unrelated >/opt/faultline/unrelated",
  ]);
  const refused = await capture("docker", [
    "exec", conflictContainer,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--layout-only", ...profileArguments,
  ], true);
  if (refused.exitCode === 0
    || !refused.output.includes("no Faultline ownership marker")) {
    throw new Error("The bootstrap accepted an unowned application root.");
  }
  await run("docker", [
    "exec", conflictContainer,
    "test", "-f", "/opt/faultline/unrelated",
  ]);

  await startContainer(dnsContainer, "127.0.0.1");
  const dnsRefused = await capture("docker", [
    "exec", dnsContainer,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--preflight-only", ...profileArguments,
  ], true);
  if (dnsRefused.exitCode === 0
    || !dnsRefused.output.includes("non-public IPv4")) {
    throw new Error("The host preflight accepted private-only public DNS.");
  }
  await run("docker", [
    "exec", dnsContainer,
    "test", "!", "-e", "/opt/faultline",
  ]);
  process.stdout.write(
    `Disposable Hub bootstrap passed with exact suffix ${suffix}.\n`,
  );
} finally {
  await capture("docker", ["rm", "--force", mainContainer], true);
  await capture("docker", ["rm", "--force", conflictContainer], true);
  await capture("docker", ["rm", "--force", dnsContainer], true);
  await capture("docker", ["image", "rm", "--force", image], true);
  await assertRemoved();
}

async function startContainer(
  name: string,
  domainAddress = "8.8.8.8",
): Promise<void> {
  await run("docker", [
    "run",
    "--detach",
    "--name", name,
    "--label", `faultline.test=hub-bootstrap-${suffix}`,
    "--add-host", `faultline.example.com:${domainAddress}`,
    image,
  ]);
}

async function runBootstrap(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--layout-only", ...profileArguments,
  ]);
}

async function layoutSnapshot(container: string): Promise<string> {
  const result = await capture("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "stat -c '%a:%U:%G:%n'",
      "/opt/faultline",
      "/opt/faultline/releases",
      "/opt/faultline/staging",
      "/var/lib/faultline",
      "/var/lib/faultline/artifacts",
      "/etc/faultline",
      "/etc/faultline/secrets",
      "/var/backups/faultline",
      "/var/lib/faultline-acme",
      "&& sha256sum",
      "/etc/faultline/compose.yml",
      "/etc/faultline/apache/faultline-http.conf",
      "/etc/faultline/apache/faultline-ssl.conf",
    ].join(" "),
  ]);
  return result.output;
}

async function validateCompose(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      `printf '%s\\n' 'FAULTLINE_RELEASE_ID=${releaseId}'`,
      "'FAULTLINE_SERVICE_GID=0'",
      "'FAULTLINE_PUBLIC_URL=https://faultline.example.com'",
      "'FAULTLINE_OIDC_ISSUER=https://identity.example.test/realms/faultline'",
      "'FAULTLINE_OIDC_CLIENT_ID=faultline-portal'",
      "'FAULTLINE_OIDC_MOBILE_CLIENT_ID=faultline-mobile'",
      "'FAULTLINE_OIDC_REDIRECT_URI=https://faultline.example.com/api/auth/oidc/callback'",
      ">/etc/faultline/runtime.env",
      "&& for name in postgres_password database_url session_secret oidc_client_secret pairing_display_secret email_classifier_api_key email_credential_key gmail_oauth_client_secret keycloak_bootstrap_password;",
      "do printf fixture >\"/etc/faultline/secrets/${name}\"; done",
      "&& printf '{}' >/etc/faultline/secrets/keycloak-realm.json",
      "&& chmod 0600 /etc/faultline/runtime.env /etc/faultline/secrets/*",
      "&& /usr/libexec/docker/cli-plugins/docker-compose",
      "--env-file /etc/faultline/runtime.env",
      "--file /etc/faultline/compose.yml config --quiet",
    ].join(" "),
  ]);
}

async function validateApache(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "shellcheck /workspace/deploy/ubuntu/bootstrap.sh",
      "/workspace/deploy/ubuntu/install-release.sh",
      "/workspace/deploy/ubuntu/configure-and-start.sh",
      "/workspace/deploy/ubuntu/remote-bootstrap-target.sh",
      "/workspace/deploy/ubuntu/lib/host-preflight.sh",
      "/workspace/deploy/ubuntu/lib/packages.sh",
      "/workspace/deploy/ubuntu/lib/apache-activation.sh",
      "/workspace/deploy/ubuntu/lib/certificate-activation.sh",
    ].join(" "),
  ]);
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "fail() { return 1; }",
      "&& source /workspace/deploy/ubuntu/lib/certificate-activation.sh",
      "&& validate_certbot_email operator@example.test",
      "&& if validate_certbot_email invalid-address; then exit 1; fi",
      "&& install_renewal_hook",
      "&& shellcheck /etc/letsencrypt/renewal-hooks/deploy/faultline-apache-reload",
      "&& grep -q 'systemctl reload apache2'",
      "/etc/letsencrypt/renewal-hooks/deploy/faultline-apache-reload",
    ].join(" "),
  ]);
  await installSharedHostSentinels(container);
  await run("docker", [
    "exec", container,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--prepare-private", ...profileArguments,
  ]);
  await assertSharedHostSentinels(container);
  await validateRemotePrivatePreparation(container);
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "test -x /opt/faultline/bin/install-release.sh",
      "&& test ! -e /etc/apache2/sites-enabled/faultline-http.conf",
      "&& test ! -e /etc/apache2/sites-enabled/faultline-ssl.conf",
      "&& tar --create --file - --directory /release-fixture .",
      "| /opt/faultline/bin/install-release.sh",
      "--profile odin-production",
      `--release-id ${releaseId}`,
      "&& test -f",
      `/opt/faultline/releases/${releaseId}/.faultline-release`,
      "&& test ! -e",
      `/opt/faultline/staging/${releaseId}.partial`,
      "&& /opt/faultline/bin/install-release.sh",
      "--profile odin-production",
      `--release-id ${releaseId} </dev/null`,
    ].join(" "),
  ]);
  await validateReleaseRefusals(container);
  await run("docker", [
    "exec", container,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--prepare-http", ...profileArguments,
  ]);
  await assertSharedHostSentinels(container);
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "printf acme-ok >/var/lib/faultline-acme/.well-known/acme-challenge/probe",
      "&& test \"$(curl --silent --header 'Host: faultline.example.com'",
      "http://127.0.0.1/.well-known/acme-challenge/probe)\" = acme-ok",
      "&& test \"$(curl --silent --output /dev/null --write-out '%{http_code}'",
      "--header 'Host: faultline.example.com' http://127.0.0.1/portal)\" = 308",
      "&& sha256sum /etc/apache2/sites-available/faultline-http.conf",
      "| awk '{print $1}' >/tmp/faultline-http-good.sha",
      "&& cp /workspace/deploy/ubuntu/apache/faultline-http.conf /tmp/faultline-http-good.conf",
      "&& printf '%s\\n' '<VirtualHost *:80>' 'broken' > /workspace/deploy/ubuntu/apache/faultline-http.conf",
    ].join(" "),
  ]);
  const rollback = await capture("docker", [
    "exec", container,
    "bash", "/workspace/deploy/ubuntu/bootstrap.sh",
    "--prepare-http", ...profileArguments,
  ], true);
  if (rollback.exitCode === 0
    || !rollback.output.includes("prior Faultline site was restored")) {
    throw new Error("The Apache activation fixture did not exercise rollback.");
  }
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "cp /tmp/faultline-http-good.conf /workspace/deploy/ubuntu/apache/faultline-http.conf",
      "&& test \"$(sha256sum /etc/apache2/sites-available/faultline-http.conf",
      "| awk '{print $1}')\" = \"$(cat /tmp/faultline-http-good.sha)\"",
      "&& apache2ctl configtest",
      "&& test \"$(curl --silent --header 'Host: faultline.example.com'",
      "http://127.0.0.1/.well-known/acme-challenge/probe)\" = acme-ok",
      "&& bash /workspace/deploy/ubuntu/bootstrap.sh --layout-only --profile odin-production",
      "&& install -d /etc/letsencrypt/live/faultline.example.com",
      "&& openssl req -x509 -newkey rsa:2048 -nodes -days 2",
      "-subj /CN=faultline.example.com",
      "-keyout /etc/letsencrypt/live/faultline.example.com/privkey.pem",
      "-out /etc/letsencrypt/live/faultline.example.com/fullchain.pem",
      ">/dev/null 2>&1",
      "&& CONFIG_ROOT=/etc/faultline",
      "&& PUBLIC_DOMAIN=faultline.example.com",
      "&& BACKUP_ROOT=/var/backups/faultline",
      "&& source /workspace/deploy/ubuntu/lib/apache-activation.sh",
      "&& fail() { printf '%s\\n' \"$1\" >&2; return 1; }",
      "&& faultline_activate_tls_site",
      "&& apache2ctl configtest",
      "&& apache2ctl stop",
    ].join(" "),
  ]);
}

async function validateRemotePrivatePreparation(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "bash /workspace/deploy/ubuntu/remote-bootstrap-target.sh --initialize",
      "&& tar --create --file - --directory /workspace deploy/ubuntu",
      "| tar --extract --file -",
      "--directory /tmp/faultline-bootstrap-odin-production",
      "--no-same-owner --no-same-permissions --delay-directory-restore",
      "&& bash /workspace/deploy/ubuntu/remote-bootstrap-target.sh --apply",
      "&& test ! -e /tmp/faultline-bootstrap-odin-production",
    ].join(" "),
  ]);
  await assertSharedHostSentinels(container);
}

async function validateReleaseRefusals(container: string): Promise<void> {
  const unownedReleaseId = "b".repeat(40);
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      `mkdir /opt/faultline/staging/${unownedReleaseId}.partial`,
      `&& printf unrelated >/opt/faultline/staging/${unownedReleaseId}.partial/keep`,
    ].join(" "),
  ]);
  const unowned = await capture("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "tar --create --file - --directory /release-fixture .",
      "| /opt/faultline/bin/install-release.sh",
      "--profile odin-production",
      `--release-id ${unownedReleaseId}`,
    ].join(" "),
  ], true);
  if (unowned.exitCode === 0
    || !unowned.output.includes("unsafe or unowned partial release")) {
    throw new Error("The release installer accepted an unowned partial directory.");
  }
  await run("docker", [
    "exec", container,
    "test", "-f",
    `/opt/faultline/staging/${unownedReleaseId}.partial/keep`,
  ]);

  const symlinkReleaseId = "c".repeat(40);
  const symlink = await capture("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "ln -s package.json /release-fixture/unsafe-link",
      "; set +e",
      "; tar --create --file - --directory /release-fixture .",
      "| /opt/faultline/bin/install-release.sh",
      "--profile odin-production",
      `--release-id ${symlinkReleaseId}`,
      "; result=$?; set -e; rm /release-fixture/unsafe-link; exit \"$result\"",
    ].join(" "),
  ], true);
  if (symlink.exitCode === 0
    || !symlink.output.includes("may not contain symbolic links")) {
    throw new Error("The release installer accepted a symbolic link.");
  }
  await run("docker", [
    "exec", container,
    "test", "!", "-e",
    `/opt/faultline/staging/${symlinkReleaseId}.partial`,
  ]);
}

async function installSharedHostSentinels(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "install -d -m 0755 /srv/shared-production",
      "&& printf shared-production >/srv/shared-production/index.html",
      "&& printf '%s\\n'",
      "'<VirtualHost *:80>'",
      "'  ServerName shared.example.test'",
      "'  DocumentRoot /srv/shared-production'",
      "'  <Directory /srv/shared-production>'",
      "'    Require all granted'",
      "'  </Directory>'",
      "'</VirtualHost>'",
      ">/etc/apache2/sites-available/shared-production.conf",
      "&& a2ensite shared-production >/dev/null",
      "&& apache2ctl configtest",
      "&& apache2ctl start",
      "&& cat /run/apache2/apache2.pid >/tmp/shared-apache.pid",
      "&& sha256sum /etc/apache2/sites-available/shared-production.conf",
      "| awk '{print $1}' >/tmp/shared-site.sha",
      "&& nohup bash -c 'exec -a pm2-sentinel sleep 120'",
      ">/tmp/pm2-sentinel.log 2>&1 & echo $! >/tmp/pm2-sentinel.pid",
    ].join(" "),
  ]);
}

async function assertSharedHostSentinels(container: string): Promise<void> {
  await run("docker", [
    "exec", container,
    "bash", "-ceu",
    [
      "test \"$(cat /run/apache2/apache2.pid)\" = \"$(cat /tmp/shared-apache.pid)\"",
      "&& kill -0 \"$(cat /tmp/pm2-sentinel.pid)\"",
      "&& test -L /etc/apache2/sites-enabled/shared-production.conf",
      "&& test \"$(sha256sum /etc/apache2/sites-available/shared-production.conf",
      "| awk '{print $1}')\" = \"$(cat /tmp/shared-site.sha)\"",
      "&& test \"$(curl --silent --header 'Host: shared.example.test'",
      "http://127.0.0.1/)\" = shared-production",
    ].join(" "),
  ]);
}

async function validateNoApplicationListeners(container: string): Promise<void> {
  const result = await capture("docker", [
    "exec", container,
    "bash", "-ceu",
    "ss -ltnH '( sport = :9680 or sport = :9681 )'",
  ]);
  if (result.output.trim()) {
    throw new Error("The layout-only bootstrap started an application listener.");
  }
}

async function assertRemoved(): Promise<void> {
  const [containers, images] = await Promise.all([
    capture("docker", [
      "ps", "--all",
      "--filter", `label=faultline.test=hub-bootstrap-${suffix}`,
      "--format", "{{.Names}}",
    ], true),
    capture("docker", [
      "images", image,
      "--format", "{{.Repository}}:{{.Tag}}",
    ], true),
  ]);
  if (containers.output.trim() || images.output.trim()) {
    throw new Error(
      `Disposable Hub bootstrap cleanup was incomplete for ${suffix}.`,
    );
  }
}

async function run(
  command: string,
  arguments_: string[],
  ignoreFailure = false,
): Promise<void> {
  const result = await capture(command, arguments_, ignoreFailure, true);
  if (result.exitCode !== 0 && !ignoreFailure) {
    throw new Error(`${command} ${arguments_[0] ?? ""} exited with ${result.exitCode}.`);
  }
}

async function capture(
  command: string,
  arguments_: string[],
  ignoreFailure = false,
  inherit = false,
): Promise<{ exitCode: number; output: string }> {
  let output = "";
  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn(command, arguments_, {
      cwd: root,
      env: process.env,
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!inherit) {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    }
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  if (exitCode !== 0 && !ignoreFailure) {
    if (output) process.stderr.write(output);
    throw new Error(`${command} ${arguments_[0] ?? ""} exited with ${exitCode}.`);
  }
  return { exitCode, output };
}

function assertDisposableName(value: string): void {
  if (!/^faultline-hub-bootstrap-(?:main|conflict|dns)-[a-f0-9]{12}$/u.test(value)) {
    throw new Error(`Refusing unsafe disposable container name: ${value}.`);
  }
}
