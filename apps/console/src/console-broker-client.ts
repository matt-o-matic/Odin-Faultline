import { BrokerClient } from "@faultline/broker-client";
import { withApiActivity, type ApiRequestInit } from "./api-activity.js";

export class ConsoleBrokerClient extends BrokerClient {
  override request<T = void>(path: string, init: ApiRequestInit = {}, allowEmpty = false): Promise<T> {
    const { workingMode, ...options } = init;
    return withApiActivity(
      (signal) => super.request<T>(path, { ...options, signal }, allowEmpty),
      { signal: init.signal, workingMode },
    );
  }
}
