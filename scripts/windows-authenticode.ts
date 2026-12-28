import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface AuthenticodeIdentity {
  subject: string;
  thumbprint: string;
}

export async function verifyAuthenticode(
  artifact: string,
): Promise<AuthenticodeIdentity> {
  if (process.platform !== "win32") {
    throw new Error("Authenticode verification must run on Windows.");
  }
  const path = resolve(artifact);
  const value = await lstat(path);
  if (!value.isFile() || value.isSymbolicLink()) {
    throw new Error("Authenticode artifact must be a regular file.");
  }
  const windowsPowerShell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
  );
  const powershell = join(windowsPowerShell, "powershell.exe");
  const script = [
    `$path = ${powershellLiteral(path)};`,
    "$signature = Get-AuthenticodeSignature -LiteralPath $path;",
    "[pscustomobject]@{",
    "Status = [string]$signature.Status;",
    "StatusMessage = [string]$signature.StatusMessage;",
    "Subject = [string]$signature.SignerCertificate.Subject;",
    "Thumbprint = [string]$signature.SignerCertificate.Thumbprint",
    "} | ConvertTo-Json -Compress",
  ].join(" ");
  const result = await execute(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 64 * 1024,
      // Pin the module path to Windows PowerShell's own modules: an inherited
      // path (for example a PowerShell 7 session) makes the 5.1 host fail to
      // autoload Microsoft.PowerShell.Security, and a writable entry could
      // shadow it.
      env: { ...process.env, PSModulePath: join(windowsPowerShell, "Modules") },
    },
  );
  const parsed = JSON.parse(result.stdout) as {
    Status?: unknown;
    StatusMessage?: unknown;
    Subject?: unknown;
    Thumbprint?: unknown;
  };
  if (parsed.Status !== "Valid"
    || typeof parsed.Subject !== "string"
    || typeof parsed.Thumbprint !== "string"
    || !/^[A-Fa-f0-9]{40,64}$/.test(parsed.Thumbprint)) {
    throw new Error(
      `Windows installer Authenticode validation failed (${
        String(parsed.Status || "no signature status")
      }): ${
        String(parsed.StatusMessage || result.stderr.trim() || "no signer certificate was reported")
          .slice(0, 1_000)
      }`,
    );
  }
  return {
    subject: parsed.Subject,
    thumbprint: parsed.Thumbprint.toUpperCase(),
  };
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
