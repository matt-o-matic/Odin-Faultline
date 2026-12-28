import { describe, expect, it } from "vitest";
import { BrokerRequestError } from "@faultline/broker-client";
import {
  classifyMobileActionFailure,
  mobileControlAccess,
  visibleMobileTabs,
} from "./mobile-control-policy";

describe("mobile control policy", () => {
  it("shows viewer state without exposing mutations", () => {
    const access = mobileControlAccess(["viewer"]);
    expect(visibleMobileTabs(["viewer"])).toEqual([
      "Signals",
      "Runs",
      "Commands",
      "Agents",
      "Approvals",
      "Config",
    ]);
    expect(access).toMatchObject({
      incidentsView: true,
      incidentsAcknowledge: false,
      investigationsManage: false,
      issuePublicationApprove: false,
      changeRequestPublicationApprove: false,
      commandsCreate: false,
      configurationManage: false,
      monitorConfigurationManage: false,
      notificationsManage: true,
    });
  });

  it("keeps operator, approver, and tenant-admin capabilities distinct", () => {
    expect(mobileControlAccess(["operator"])).toMatchObject({
      incidentsAcknowledge: true,
      investigationsManage: true,
      issuePublicationApprove: true,
      changeRequestPublicationApprove: true,
      commandsCreate: true,
      configurationManage: false,
    });
    expect(mobileControlAccess(["approver"])).toMatchObject({
      incidentsAcknowledge: false,
      investigationsManage: false,
      issuePublicationApprove: true,
      changeRequestPublicationApprove: true,
      commandsCreate: false,
    });
    expect(mobileControlAccess(["tenant-admin"])).toEqual(
      expect.objectContaining({
        configurationManage: true,
        monitorConfigurationManage: true,
        commandsCreate: true,
      }),
    );
  });

  it("classifies denied, stale, and unavailable action outcomes", () => {
    expect(classifyMobileActionFailure(
      new BrokerRequestError("No", 403, {}),
    )).toMatchObject({
      kind: "denied",
      refreshRequired: false,
    });
    expect(classifyMobileActionFailure(
      new BrokerRequestError(
        "Configuration changed.",
        409,
        { currentRevisionId: "cfg_new" },
      ),
    )).toMatchObject({
      kind: "stale",
      refreshRequired: true,
    });
    expect(classifyMobileActionFailure(
      new TypeError("Network unavailable"),
    )).toEqual({
      kind: "unavailable",
      message: "Network unavailable",
      refreshRequired: true,
    });
  });
});
