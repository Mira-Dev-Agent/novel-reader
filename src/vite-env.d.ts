/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The Android app's package name, set at build time; see src/appUpdate/hint.ts. */
  readonly VITE_ANDROID_PACKAGE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
