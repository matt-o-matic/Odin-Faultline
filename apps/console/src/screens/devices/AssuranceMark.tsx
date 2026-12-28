import type { DeviceRecord } from "@faultline/contracts";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Tooltip } from "../../components/overlays.js";

const providerNames: Record<DeviceRecord["assuranceProvider"], string> = {
  windows_tpm: "Windows TPM",
  linux_tpm: "Linux TPM",
  macos_secure_enclave: "macOS Secure Enclave",
  windows_dpapi: "Windows DPAPI",
  linux_restricted_file: "Linux restricted file",
  macos_keychain: "macOS Keychain",
  legacy_unbound: "legacy unbound identity",
};

export function AssuranceMark({ device, showLabel = false }: {
  device: Pick<DeviceRecord, "assuranceLevel" | "assuranceProvider" | "identityState">;
  showLabel?: boolean;
}) {
  const trusted = device.assuranceLevel === "hardware_bound" && device.identityState === "bound";
  const label = trusted ? "Hardware-bound" : device.identityState === "legacy_unbound" ? "Legacy identity" : "Reduced assurance";
  const detail = trusted
    ? `${label}: this Device identity is protected by ${providerNames[device.assuranceProvider]}.`
    : `${label}: ${providerNames[device.assuranceProvider]} cannot provide hardware-bound Device proof.`;
  const Icon = trusted ? ShieldCheck : ShieldAlert;

  return (
    <Tooltip content={detail}><span
      className={`assurance-mark ${trusted ? "trusted" : "reduced"}`}
      tabIndex={0}
      aria-label={detail}
      role="img"
    >
      <Icon size={16} aria-hidden="true" />
      {showLabel && <span>{label}</span>}
    </span></Tooltip>
  );
}
