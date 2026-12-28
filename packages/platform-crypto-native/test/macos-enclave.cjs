const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createPublicKey, verify } = require("node:crypto");
const { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync, symlinkSync, unlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");

// Always creates disposable keys. This does not exercise installed-agent upgrades.
const bindingPath = resolve(process.argv[2] || join(__dirname, "../build/Release/faultline_platform_crypto.node"));
const binding = require(bindingPath);
const root = mkdtempSync(join(tmpdir(), "faultline-enclave-regression-"));
try {
  const capability = binding.probe(root);
  assert.equal(capability.hardwareBacked, true, capability.detail);
  const store = join(root, "secure-enclave-keys");
  assert.deepEqual(readdirSync(store), [], "probe must delete its key");
  const key = binding.createKey(root, "device", "Disposable regression key");
  assert.match(key.keyId, /^faultline-se-device-/);
  assert.equal(key.assuranceEvidence.hardwareBacked, true);
  const keyPath = join(store, key.keyId);
  assert.equal(statSync(store).mode & 0o777, 0o700);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  const challenge = "cross-process enclave signing\0including unicode: \u2603";
  const signature = JSON.parse(execFileSync(process.execPath, ["-e", [
    "const binding = require(process.argv[1]);",
    "const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));",
    "process.stdout.write(JSON.stringify(binding.sign(input.root, input.keyId, input.challenge)));",
  ].join("\n"), bindingPath], {
    input: JSON.stringify({ root, keyId: key.keyId, challenge }),
    encoding: "utf8", timeout: 15000,
  }));
  assert(verify("sha256", Buffer.from(challenge), createPublicKey({ key: key.publicJwk, format: "jwk" }),
    Buffer.from(signature.signature, "base64url")));
  assert.throws(() => binding.sign(root, "foreign-key", challenge), /non-Faultline/);
  assert.throws(() => binding.deleteKey(root, "../foreign-key"), /non-Faultline/);
  chmodSync(keyPath, 0o644);
  assert.throws(() => binding.sign(root, key.keyId, challenge), /invalidStore/);
  chmodSync(keyPath, 0o600);
  binding.deleteKey(root, key.keyId);
  assert.throws(() => binding.sign(root, key.keyId, challenge), /storageFailure/);
  const target = join(root, "foreign-file");
  writeFileSync(target, "invalid sealed representation", { mode: 0o600 });
  symlinkSync(target, keyPath);
  assert.throws(() => binding.sign(root, key.keyId, challenge), /storageFailure/);
  unlinkSync(keyPath);
  writeFileSync(keyPath, "invalid sealed representation", { mode: 0o600 });
  assert.throws(() => binding.sign(root, key.keyId, challenge), /platform code/);
  binding.deleteKey(root, key.keyId);
  assert.deepEqual(readdirSync(store), []);
  console.log("PASS: Secure Enclave create, cross-process restore, sign, verify, delete, handle and storage rejection.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
