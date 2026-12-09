import { version } from "@root/package.json";

/**
 * App version, read from package.json (the single source of truth) at build time. A named import lets the
 * bundler keep only this field instead of embedding the whole package.json in the app.
 */
export const APP_VERSION: string = version;
