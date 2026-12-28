import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const privatePath = resolve(process.argv[2] ?? "data/signing/faultline-release-private.pem");
const publicPath = resolve(process.argv[3] ?? "data/signing/faultline-release-public.pem");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
await Promise.all([mkdir(dirname(privatePath), { recursive: true }), mkdir(dirname(publicPath), { recursive: true })]);
await writeFile(privatePath, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
await writeFile(publicPath, publicKey.export({ format: "pem", type: "spki" }), { mode: 0o644 });
process.stdout.write(`Public key: ${publicPath}\nPrivate signing key: ${privatePath} (keep outside the broker and CI logs)\n`);
