import { describe, expect, it } from "vitest";
import {
  isNewerThan,
  parseAppManifest,
  parseAppVersion,
  versionCode,
  versionCodeOf,
  type AppManifest,
} from "@/shared/appUpdate.ts";

const manifest: AppManifest = {
  version: "1.1.0",
  versionCode: 10100,
  url: "/api/app/android/apk",
  sha256: "0123456789abcdef".repeat(4),
  size: 1024,
};

describe("app versions", () => {
  it("parses MAJOR.MINOR.PATCH within the encodable range", () => {
    expect(parseAppVersion("1.0.0")).toEqual({ major: 1, minor: 0, patch: 0 });
    expect(parseAppVersion("9999.99.99")).toEqual({ major: 9999, minor: 99, patch: 99 });
    for (const bad of [
      "0.1.0",
      "10000.0.0",
      "1.100.0",
      "1.0.100",
      "1.0",
      "1.0.0.0",
      "01.0.0",
      "1.00.0",
      "v1.0.0",
      " 1.0.0",
      "1.0.0-beta",
      "",
    ])
      expect(parseAppVersion(bad), bad).toBeNull();
  });

  it("works out the version code with the app's formula", () => {
    expect(versionCodeOf("1.0.0")).toBe(10000);
    expect(versionCodeOf("1.1.0")).toBe(10100);
    expect(versionCodeOf("2.3.45")).toBe(20345);
    expect(versionCode({ major: 9999, minor: 99, patch: 99 })).toBe(99999999);
    expect(versionCodeOf("1.0.100")).toBeNull();
  });

  it("offers only a higher version code, or any version when none is installed", () => {
    expect(isNewerThan(manifest, 10000)).toBe(true);
    expect(isNewerThan(manifest, 10100)).toBe(false);
    expect(isNewerThan(manifest, 10200)).toBe(false);
    expect(isNewerThan(manifest, null)).toBe(true);
  });
});

describe("update manifest", () => {
  it("accepts a valid manifest and drops unknown fields", () => {
    expect(parseAppManifest({ ...manifest, notes: "x" })).toEqual({ ok: true, value: manifest });
  });

  it("accepts the largest allowed size", () => {
    expect(parseAppManifest({ ...manifest, size: 64 * 1024 * 1024 }).ok).toBe(true);
  });

  it.each([
    ["a url other than the APK route", { ...manifest, url: "/api/app/android/apk?x" }],
    ["an absolute url", { ...manifest, url: "https://example.test/api/app/android/apk" }],
    ["an upper-case checksum", { ...manifest, sha256: manifest.sha256.toUpperCase() }],
    ["a checksum of the wrong length", { ...manifest, sha256: `${manifest.sha256}0` }],
    ["a size over 64 MiB", { ...manifest, size: 64 * 1024 * 1024 + 1 }],
    ["a negative size", { ...manifest, size: -1 }],
    ["a size given as a string", { ...manifest, size: "1024" }],
    ["a versionCode that disagrees with the version", { ...manifest, versionCode: 10101 }],
    ["a version out of range", { ...manifest, version: "1.100.0", versionCode: 20000 }],
    ["a malformed version", { ...manifest, version: "1.1" }],
    ["not an object", "1.1.0"],
  ])("refuses %s", (_name, data) => {
    expect(parseAppManifest(data).ok).toBe(false);
  });
});
