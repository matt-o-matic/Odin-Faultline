import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";

export async function readInternalToken(projectRoot: string): Promise<string> {
  const path = resolve(projectRoot, "data/internal-token");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const token = (await readFile(path, "utf8")).trim();
      if (token) return token;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    }
  }
  throw new Error("Broker internal identity is unavailable");
}

export function internalGuard(token: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      return reply.code(401).send({ error: "Internal service authentication required" });
    }
  };
}
