import {
  T3StreamEndedError,
  T3TransportError,
  type T3ThreadProjection,
  type T3Transport,
} from "./t3-client.js";
import {
  appendSnapshotTranscript,
  observeProjection,
  type ActiveT3Session,
  type T3Capture,
} from "./t3-engine-support.js";
import { observeT3ThreadState } from "./t3-project-session.js";
import { latestRun } from "./t3-projection.js";
import {
  expectedTerminalThread,
  observeExpectedTurn,
  type ExpectedT3Turn,
} from "./t3-turn-coordination.js";

interface TerminalRecoveryInput {
  active: ActiveT3Session;
  capture: T3Capture;
  expectedTurn?: ExpectedT3Turn;
  stopAtSynchronized?: boolean;
}

/**
 * After the stream drops, reads the thread once: a turn that finished while
 * Faultline was disconnected needs no reconnect.
 */
export async function recoverTerminalThread(
  transport: T3Transport,
  input: TerminalRecoveryInput,
): Promise<T3ThreadProjection | undefined> {
  try {
    const current = await transport.getThread(input.active.threadId);
    observeProjection(input.capture, current);
    observeT3ThreadState(input.active, current.projection);
    input.active.turnId = latestRun(current.projection)?.id;
    if (input.expectedTurn) observeExpectedTurn(input.expectedTurn, current.projection);
    if (input.stopAtSynchronized
      || !expectedTerminalThread(current.projection, input.expectedTurn)) return undefined;
    appendSnapshotTranscript(input.capture, current.projection);
    return current.projection;
  } catch (error) {
    if (error instanceof T3TransportError || error instanceof T3StreamEndedError) {
      return undefined;
    }
    throw error;
  }
}
