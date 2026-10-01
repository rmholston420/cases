import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * CASES web GUI (Slice 1).
 *
 * Dev server binds loopback 8421 (var/config/ports.json → webDevelopment)
 * and proxies the API to the control plane on 8420. The browser never
 * contacts the inference server (port 8090) directly (spec DoD).
 */
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 8421,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8420",
        changeOrigin: false
      },
      "/healthz": {
        target: "http://127.0.0.1:8420",
        changeOrigin: false
      }
    }
  },
  build: {
    outDir: "dist",
    sourcemap: true
  }
});
