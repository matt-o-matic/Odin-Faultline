import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ClamavInstreamScanner } from "./clamav.js";

class FakeSocket extends EventEmitter {
  writes: Buffer[] = [];
  write(value: Uint8Array | string): boolean { this.writes.push(Buffer.from(value)); return true; }
  destroy(): this { return this; }
}

describe("ClamAV INSTREAM scanner", () => {
  it("streams bytes and fails closed on infection", async () => {
    const socket = new FakeSocket();
    const scanner = new ClamavInstreamScanner({ endpoint: { socketPath: "/var/run/clamav/clamd.sock" }, connectImpl: () => socket as any, timeoutMs: 500 });
    const promise = scanner.scan(new Uint8Array([1, 2, 3]));
    socket.emit("connect");
    socket.emit("data", Buffer.from("stream: Eicar-Test-Signature FOUND\0"));
    const result = await promise;
    expect(result).toEqual({ state: "infected", signature: "Eicar-Test-Signature" });
    expect(socket.writes[0]?.toString("binary")).toBe("zINSTREAM\0");
    expect(socket.writes[1]?.readUInt32BE(0)).toBe(3);
  });

  it("accepts clamd's NUL-terminated INSTREAM response", async () => {
    const socket = new FakeSocket();
    const scanner = new ClamavInstreamScanner({ endpoint: { socketPath: "/var/run/clamav/clamd.sock" }, connectImpl: () => socket as any, timeoutMs: 500 });
    const promise = scanner.scan(new Uint8Array([1]));
    socket.emit("connect");
    socket.emit("data", Buffer.from("stream: OK\0"));
    await expect(promise).resolves.toEqual({ state: "clean" });
  });

  it("fails closed on a scanner that never responds", async () => {
    const socket = new FakeSocket();
    const scanner = new ClamavInstreamScanner({ endpoint: { socketPath: "/var/run/clamav/clamd.sock" }, connectImpl: () => socket as any, timeoutMs: 10 });
    const promise = scanner.scan(new Uint8Array([1]));
    socket.emit("connect");
    await expect(promise).resolves.toEqual({ state: "failed", reason: "timeout" });
  });

  it("rejects non-loopback TCP endpoints", () => {
    expect(() => new ClamavInstreamScanner({ endpoint: { host: "10.0.0.5", port: 3310 } })).toThrow(/loopback/i);
  });

  it("checks clamd readiness and accepts the native signature-date format", async () => {
    const socket = new FakeSocket();
    const scanner = new ClamavInstreamScanner({ endpoint: { socketPath: "/var/run/clamav/clamd.sock" }, connectImpl: () => socket as any, timeoutMs: 500, maxSignatureAgeMs: 3 * 24 * 60 * 60 * 1_000 });
    const readiness = scanner.readiness();
    socket.emit("connect");
    socket.emit("data", Buffer.from("PONG\0"));
    await Promise.resolve();
    socket.emit("connect");
    const now = new Date();
    const weekday = now.toLocaleString("en-US", { weekday: "short", timeZone: "UTC" });
    const month = now.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    const day = now.getUTCDate();
    const time = now.toISOString().slice(11, 19);
    const year = now.getUTCFullYear();
    socket.emit("data", Buffer.from(`ClamAV 1.4.3/27523/${weekday} ${month} ${day} ${time} ${year}\0`));
    await expect(readiness).resolves.toMatchObject({ state: "clean" });
    expect(socket.writes.map((write) => write.toString("binary"))).toEqual(["zPING\0", "zVERSION\0"]);
  });
});
