import { resolve } from "node:path";
import { AgentTokenService } from "../services/broker/src/agent-token-service.js";

if (process.env.FAULTLINE_AGENT_TOKEN_KEY_RING) throw new Error("This deployment uses an environment-managed key ring. Rotate the deployment secret with an overlap instead.");
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.cwd());
const service = await AgentTokenService.create(resolve(projectRoot, "data/agent-token-keys.json"));
const overlapMinutes = Number(process.argv[2] ?? 90);
if (!Number.isInteger(overlapMinutes) || overlapMinutes < 60 || overlapMinutes > 24 * 60) throw new Error("Overlap must be 60–1440 minutes.");
const kid = await service.rotate(overlapMinutes);
process.stdout.write(`Activated agent token signing key ${kid}; the previous key remains valid for ${overlapMinutes} minutes.\n`);
