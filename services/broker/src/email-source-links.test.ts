import { describe, expect, it } from "vitest";
import { emailSourceLinks } from "./email-source-links.js";

describe("email source links", () => {
  it("links a Gmail message by its hexadecimal provider id", () => {
    expect(emailSourceLinks({
      intakeId: "email_intake_one",
      adapterId: "gmail",
      providerMessageId: "1a0a0e54e8ade8a8",
    })).toEqual({
      intakeReview: "/settings?tab=email&section=review&intake=email_intake_one",
      provider: { label: "Open in Gmail", url: "https://mail.google.com/mail/#all/1a0a0e54e8ade8a8" },
    });
  });

  it("links a Microsoft 365 message through the Outlook deep link", () => {
    const links = emailSourceLinks({
      intakeId: "email_intake_two",
      adapterId: "microsoft-365",
      providerMessageId: "AAMkAGI2T=",
    });
    expect(links.provider?.url).toBe("https://outlook.office.com/mail/deeplink/read/AAMkAGI2T%3D");
  });

  it("offers only the intake review for IMAP, a missing id, or an id that is not a Gmail id", () => {
    expect(emailSourceLinks({ intakeId: "email_intake_three", adapterId: "imap", providerMessageId: "42" }))
      .toEqual({ intakeReview: "/settings?tab=email&section=review&intake=email_intake_three" });
    expect(emailSourceLinks({ intakeId: "email_intake_three", adapterId: "gmail" }).provider).toBeUndefined();
    expect(emailSourceLinks({ intakeId: "email_intake_three", adapterId: "gmail", providerMessageId: "<not-hex@example.com>" }).provider)
      .toBeUndefined();
  });
});
