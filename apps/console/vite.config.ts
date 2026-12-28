import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: process.env.FAULTLINE_PORTAL_HOST ?? "127.0.0.1",
    port: Number(process.env.FAULTLINE_CONSOLE_PORT ?? 9680),
    strictPort: true,
    proxy: {
      "/api": {
        target: process.env.FAULTLINE_CONSOLE_BROKER_ORIGIN ?? "http://127.0.0.1:9681",
        changeOrigin: true,
        xfwd: true,
      },
      // Local MCP OAuth and server endpoints, so consent shares the console origin.
      "/mcp": {
        target: process.env.FAULTLINE_CONSOLE_BROKER_ORIGIN ?? "http://127.0.0.1:9681",
        changeOrigin: true,
        xfwd: true,
      },
      "/oauth": {
        target: process.env.FAULTLINE_CONSOLE_BROKER_ORIGIN ?? "http://127.0.0.1:9681",
        changeOrigin: true,
        xfwd: true,
      },
      "/.well-known/oauth-": {
        target: process.env.FAULTLINE_CONSOLE_BROKER_ORIGIN ?? "http://127.0.0.1:9681",
        changeOrigin: true,
        xfwd: true,
      },
      "/releases": {
        target: process.env.FAULTLINE_CONSOLE_BROKER_ORIGIN ?? "http://127.0.0.1:9681",
        changeOrigin: true,
        xfwd: true,
      },
    },
  },
});
