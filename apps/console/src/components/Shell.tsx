import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, ChartNoAxesCombined, CircleUserRound, GitBranch, Moon, Radio, Settings, Smartphone, Sun, TerminalSquare } from "lucide-react";
import { type ReactNode } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../auth.js";
import { useSystem } from "../system.js";
import { useTheme } from "../theme.js";
import { BrandLogo } from "./BrandLogo.js";
import { Tooltip } from "./overlays.js";

const navigation = [
  { to: "/incidents", label: "Incidents", icon: AlertTriangle },
  { to: "/runs", label: "Runs", icon: TerminalSquare },
  { to: "/reports", label: "Reports", icon: ChartNoAxesCombined },
  { to: "/repositories", label: "Repos", icon: GitBranch },
  { to: "/sources", label: "Sources", icon: Radio },
  { to: "/devices", label: "Devices", icon: Smartphone },
  { to: "/settings", label: "Settings", icon: Settings },
];

export function Shell() {
  const location = useLocation();
  const { attention } = useSystem();
  return (
    <div className="app-shell">
      <nav className="navigation" aria-label="Primary">
        <NavLink className="brand" to="/incidents" aria-label="Faultline incidents">
          <BrandLogo variant="horizontal" />
          <BrandLogo variant="stacked" />
        </NavLink>
        <div className="nav-items">
          {navigation.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} className={({ isActive }) => isActive ? "active" : ""}>
              <Icon size={18} aria-hidden="true" /><span>{label}</span>
              {to === "/incidents" && attention && attention.total > 0 && <span className="nav-attention-count" aria-label={`${attention.total} incidents need attention, ${attention.operatorHolds} operator holds`}>{attention.total > 99 ? "99+" : attention.total}</span>}
            </NavLink>
          ))}
        </div>
      </nav>
      <main className="workspace">
        <AnimatePresence mode="wait">
          <motion.div key={location.pathname} className="route-surface" initial={{ opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }} transition={{ duration: 0.16 }}>
            <Outlet />
          </motion.div>
        </AnimatePresence>
      </main>
    </div>
  );
}

export function ScreenHeader({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  const { hubReachable, streamConnected } = useSystem();
  const { resolved, toggle } = useTheme();
  const { auth } = useAuth();
  const systemState = browserHubConnectionState(
    streamConnected,
    hubReachable,
  );
  const systemDetail = systemState === "live"
    ? "This browser is connected to the Hub."
    : systemState === "degraded"
      ? "This browser can reach the Hub, but one connection channel is recovering."
      : "This browser is reconnecting to the Hub.";
  return (
    <header className="workspace-header">
      <div>
        <div className="title-row"><h1>{title}</h1><Tooltip content={systemDetail} placement="bottom"><span className={`connection-state is-${systemState}`} tabIndex={0} role="status" aria-label={systemDetail}><span className="pulse-dot" />{systemState === "live" ? "Live" : systemState === "degraded" ? "Degraded" : "Reconnecting"}</span></Tooltip></div>
        <p>{description}</p>
      </div>
      <div className="header-actions">
        {children}
        <Tooltip content={`Use ${resolved === "dark" ? "light" : "dark"} theme`} placement="bottom"><button className="icon-button" aria-label={`Use ${resolved === "dark" ? "light" : "dark"} theme`} onClick={toggle}>
          {resolved === "dark" ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
        </button></Tooltip>
        <Tooltip content="Settings" placement="bottom"><NavLink className="account-button" aria-label="Open account settings" to="/settings">
          <CircleUserRound size={18} aria-hidden="true" /><span>{auth.state === "authenticated" ? auth.user.displayName : "Account"}</span>
        </NavLink></Tooltip>
      </div>
    </header>
  );
}

// This header is exclusively browser-to-Hub status. Device and service health
// belong on their own screens and must never participate in this state.
function browserHubConnectionState(
  streamConnected: boolean,
  hubReachable: boolean | undefined,
): "live" | "degraded" | "reconnecting" {
  if (streamConnected && hubReachable !== false) return "live";
  if (streamConnected || hubReachable) return "degraded";
  return "reconnecting";
}
