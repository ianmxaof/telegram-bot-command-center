import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Dev/preview proxy: /api/* -> VITE_PROXY_TARGET (default http://127.0.0.1:8000).
 * When TBCC_INTERNAL_API_KEY is set in the repo-root .env, the proxy adds it server-side
 * so the browser never sees the key.
 */
function apiProxy(env: Record<string, string>) {
  const target = (env.VITE_PROXY_TARGET || "http://127.0.0.1:8000").trim().replace(/\/$/, "");
  const internalKey = (env.TBCC_INTERNAL_API_KEY || "").trim();
  return {
    target,
    changeOrigin: true,
    secure: target.startsWith("https"),
    timeout: 600_000,
    proxyTimeout: 600_000,
    rewrite: (p: string) => p.replace(/^\/api/, ""),
    configure: (proxy: { on: (ev: string, fn: (...args: unknown[]) => void) => void }) => {
      proxy.on("proxyReq", (proxyReq: { setHeader: (k: string, v: string) => void }) => {
        if (internalKey) proxyReq.setHeader("X-TBCC-Internal-Key", internalKey);
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // .env lives at the repository root, next to docker-compose.yml.
  const env = loadEnv(mode, path.resolve(__dirname, ".."), "");
  const proxy = { "/api": apiProxy(env) };
  return {
    plugins: [react()],
    server: { port: 5173, host: "127.0.0.1", strictPort: true, proxy },
    preview: { port: 5173, host: "127.0.0.1", strictPort: true, proxy },
  };
});
