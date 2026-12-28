import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import type { DeviceWithEndpoints } from "../api.js";
import { Dialog } from "./Dialog.js";
import { T3RecoveryPanel } from "./T3RecoveryPanel.js";

export function DeviceEngineAttention({ device, onRecovered }: {
  device: DeviceWithEndpoints;
  onRecovered(): Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(device.engineAttention);
  const attention = device.engineAttention ?? (open ? selected : undefined);
  if (!attention) return null;
  return <>
    {device.engineAttention && <div className="catalog-strip attention device-engine-attention" role="status">
      <AlertTriangle size={17} aria-hidden="true" />
      <span><strong>{device.friendlyName} needs attention</strong>{attention.message}</span>
      {attention.adapterId === "t3" && <button className="button secondary" onClick={() => { setSelected(attention); setOpen(true); }}>Reconnect T3</button>}
    </div>}
    <Dialog open={open} title="Reconnect T3" onClose={() => setOpen(false)}>
      {open && <T3RecoveryPanel agentId={attention.agentId} displayName={device.friendlyName} onRecovered={onRecovered} />}
    </Dialog>
  </>;
}
