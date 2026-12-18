/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Absolute API origin for static hosting without a proxy. Default: same-origin `/api`. */
  readonly VITE_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
