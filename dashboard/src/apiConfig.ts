/**
 * Base URL for the TBCC API.
 *
 * - Dev (`npm run dev`): `/api`, proxied by Vite to VITE_PROXY_TARGET (default http://127.0.0.1:8000).
 * - Docker / nginx: `/api`, proxied by nginx to the `api` service.
 * - Static hosting elsewhere: set VITE_API_BASE at build time (e.g. https://tbcc.example.com).
 */
export function getApiBase(): string {
  const raw = (import.meta.env.VITE_API_BASE as string | undefined)?.trim();
  return raw ? raw.replace(/\/$/, "") : "/api";
}
