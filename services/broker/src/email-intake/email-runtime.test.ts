import { describe, expect, it } from "vitest";
import { emailClassifierRuntimeHealth } from "./email-runtime.js";

describe("email classifier runtime health", () => {
  it("degrades partial configuration instead of throwing during broker boot", () => {
    const health = emailClassifierRuntimeHealth({
      FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL:
        "https://api.openai.com/v1/responses",
      FAULTLINE_EMAIL_CLASSIFIER_MODEL: "gpt-5.6-luna",
    });

    expect(health).toMatchObject({
      state: "disabled",
      detail: expect.stringContaining("must be configured together"),
    });
  });
});
