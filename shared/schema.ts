/**
 * Content schema shared by the app, the Worker and the local upload tool.
 *
 * Every content file carries `schemaVersion`. The app refuses files whose major version is newer than
 * the one it was built with, so a newer converter can't silently produce content an older reader
 * misrenders.
 */
export const SCHEMA_VERSION = 1;
