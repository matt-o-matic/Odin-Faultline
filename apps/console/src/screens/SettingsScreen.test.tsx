import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { buildPoliciesConfiguration, initialSettingsTab, SettingsScreen } from "./SettingsScreen.js";

const stubs = vi.hoisted(() => ({
  auth: {
    auth: {
      state: "authenticated" as const,
      method: "local" as const,
      user: {
        displayName: "Test User",
        organizationId: "test-org",
        roles: ["tenant-admin"],
      },
    },
    logout: vi.fn(),
  },
  theme: {
    preference: "system" as const,
    resolved: "light" as const,
    setPreference: vi.fn(),
    toggle: vi.fn(),
  },
  system: {
    health: {
      device: { worker: { writeMode: "dry-run" } },
    },
    hubReachable: true,
    streamConnected: true,
  },
}));

vi.mock("../auth.js", () => ({ useAuth: () => stubs.auth }));
vi.mock("../theme.js", () => ({ useTheme: () => stubs.theme }));
vi.mock("../system.js", () => ({ useSystem: () => stubs.system }));

describe("settings tab selection", () => {
  it("builds one coherent policy publication for retention, email, and triage", () => {
    const result = buildPoliciesConfiguration({ repositories: [] } as any, {
      detailedDays: 14,
      highLevelDays: 180,
      recurrenceHours: 12.5,
      nanoClassTier: "nano-class",
      miniClassTier: "mini-class",
      semanticClustering: true,
      emailIngestion: { accounts: ["account"], filters: ["filter"], attachmentLimits: { maxAttachmentBytes: 1 } } as any,
      confidenceThreshold: 0.8,
      canManageEmail: true,
    });
    expect(result).toMatchObject({
      retention: { detailedDays: 14, highLevelDays: 180 },
      triage: { recurrenceWindowMinutes: 750, nanoClassTier: "nano-class", miniClassTier: "mini-class", semanticClustering: true },
      emailIngestion: { accounts: ["account"], filters: ["filter"], confidenceThreshold: 0.8 },
    });
  });

  it("does not rewrite hidden email policy fields for non-email managers", () => {
    const emailIngestion = {
      accounts: ["account"],
      filters: ["filter"],
      confidenceThreshold: 0.91,
      attachmentLimits: { maxAttachmentBytes: 1 },
    };
    const result = buildPoliciesConfiguration({ repositories: [], emailIngestion } as any, {
      detailedDays: 14,
      highLevelDays: 180,
      recurrenceHours: 12,
      nanoClassTier: "nano-class",
      miniClassTier: "mini-class",
      semanticClustering: false,
      emailIngestion: emailIngestion as any,
      confidenceThreshold: 0.2,
      canManageEmail: false,
    });
    expect(result.emailIngestion).toBe(emailIngestion);
  });

  it("accepts an ordinary 24-hour recurrence without rejecting minute-derived values", () => {
    const result = buildPoliciesConfiguration({ repositories: [] } as any, {
      detailedDays: 14,
      highLevelDays: 180,
      recurrenceHours: 24,
      nanoClassTier: "nano-class",
      miniClassTier: "mini-class",
      semanticClustering: false,
      confidenceThreshold: 0.65,
      canManageEmail: false,
    });
    expect(result.triage.recurrenceWindowMinutes).toBe(1_440);

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SettingsScreen />
      </MemoryRouter>,
    );
    const recurrenceField = html.slice(html.indexOf("Recurrence window (hours)"), html.indexOf("Nano classifier tier"));
    expect(recurrenceField).toContain('min="0.016666666666666666"');
    expect(recurrenceField).toContain('step="any"');
    expect(recurrenceField).toContain('value="24"');
  });

  it("returns to Email ingestion for an OAuth callback", () => {
    expect(initialSettingsTab("?email_oauth=1&state=callback")).toBe("email");
  });

  it("selects Integrations from the current router URL", () => {
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={["/settings?tab=integrations"]}><SettingsScreen /></MemoryRouter>);
    expect(html).toContain('id="settings-tab-integrations" class="active"');
    expect(html).toContain("Manage providers");
  });
});
