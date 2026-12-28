import { safeErrorMessage } from "@faultline/contracts";
import { HttpT3Transport } from "./t3-client.js";
import { T3EngineAdapter } from "./t3-engine.js";
import {
  defaultT3LocalSettings,
  loadT3LocalSettings,
} from "./t3-local-settings.js";

export async function createT3Engine(
  projectRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<T3EngineAdapter> {
  const settings = await loadT3LocalSettings(projectRoot, environment).then(
    (value) => ({ ...value, configurationFailure: undefined }),
    (error) => ({
      ...defaultT3LocalSettings(projectRoot),
      configurationFailure: safeErrorMessage(
        error,
        "The local T3 settings are invalid.",
      ),
    }),
  );
  return new T3EngineAdapter({
    transport: new HttpT3Transport({
      endpoint: settings.endpoint,
      accessTokenFile: settings.accessTokenFile,
    }),
    projectId: settings.projectId,
    configurationFailure: settings.configurationFailure,
    connectionSettings: settings.configurationFailure ? undefined : settings,
  });
}
