import pkg from "../../package.json" with { type: "json" };

/** App version, read from package.json (the single source of truth) at build time. */
export const APP_VERSION: string = pkg.version;
