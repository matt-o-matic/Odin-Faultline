import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider, useAuth } from "./auth.js";
import {
  AuthScreen,
  AuthUnavailableScreen,
} from "./components/AuthScreen.js";
import { BrandLogo } from "./components/BrandLogo.js";
import { Shell } from "./components/Shell.js";
import { SystemProvider } from "./system.js";
import { ThemeProvider } from "./theme.js";
import { WorkingIndicator } from "./components/WorkingIndicator.js";

const IncidentsScreen = lazy(() => import("./screens/IncidentsScreen.js").then((module) => ({ default: module.IncidentsScreen })));
const IncidentDetailScreen = lazy(() => import("./screens/IncidentDetailScreen.js").then((module) => ({ default: module.IncidentDetailScreen })));
const RunsScreen = lazy(() => import("./screens/RunsScreen.js").then((module) => ({ default: module.RunsScreen })));
const ApprovalsScreen = lazy(() => import("./screens/ApprovalsScreen.js").then((module) => ({ default: module.ApprovalsScreen })));
const ReportsScreen = lazy(() => import("./screens/ReportsScreen.js").then((module) => ({ default: module.ReportsScreen })));
const RepositoriesScreen = lazy(() => import("./screens/RepositoriesScreen.js").then((module) => ({ default: module.RepositoriesScreen })));
const SourcesScreen = lazy(() => import("./screens/SourcesScreen.js").then((module) => ({ default: module.SourcesScreen })));
const DevicesScreen = lazy(() => import("./screens/DevicesScreen.js").then((module) => ({ default: module.DevicesScreen })));
const DeviceDetailScreen = lazy(() => import("./screens/DeviceDetailScreen.js").then((module) => ({ default: module.DeviceDetailScreen })));
const ActivityScreen = lazy(() => import("./screens/ActivityScreen.js").then((module) => ({ default: module.ActivityScreen })));
const SettingsScreen = lazy(() => import("./screens/SettingsScreen.js").then((module) => ({ default: module.SettingsScreen })));

export function App() {
  return <ThemeProvider><WorkingIndicator /><AuthProvider><Portal /></AuthProvider></ThemeProvider>;
}

function Portal() {
  const { auth } = useAuth();
  if (auth.state === "loading") return <main className="auth-shell loading-shell"><BrandLogo variant="stacked" /><p>Opening Faultline…</p></main>;
  if (auth.state === "unavailable") return <AuthUnavailableScreen />;
  if (auth.state === "setup" || auth.state === "login") return <AuthScreen mode={auth.state} />;
  return <BrowserRouter><SystemProvider><Routes><Route element={<Shell />}><Route index element={<Navigate to="/incidents" replace />} /><Route path="incidents" element={screen(<IncidentsScreen />)} /><Route path="incidents/:incidentId" element={screen(<IncidentDetailScreen />)} /><Route path="runs" element={screen(<RunsScreen />)} /><Route path="runs/:runId" element={screen(<RunsScreen />)} /><Route path="approvals" element={screen(<ApprovalsScreen />)} /><Route path="reports" element={screen(<ReportsScreen />)} /><Route path="repositories" element={screen(<RepositoriesScreen />)} /><Route path="repositories/:owner/:name" element={screen(<RepositoriesScreen />)} /><Route path="sources" element={screen(<SourcesScreen />)} /><Route path="sources/:sourceId" element={screen(<SourcesScreen />)} /><Route path="devices" element={screen(<DevicesScreen />)} /><Route path="devices/:deviceId/:agentRole/configuration" element={screen(<DeviceDetailScreen />)} /><Route path="devices/:deviceId" element={screen(<DeviceDetailScreen />)} /><Route path="activity" element={screen(<ActivityScreen />)} /><Route path="settings" element={screen(<SettingsScreen />)} /><Route path="*" element={<Navigate to="/incidents" replace />} /></Route></Routes></SystemProvider></BrowserRouter>;
}

function screen(content: ReactNode) {
  return <Suspense fallback={<section className="empty-state" aria-live="polite"><p>Loading view…</p></section>}>{content}</Suspense>;
}
