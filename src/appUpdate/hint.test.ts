import { describe, expect, it } from "vitest";
import { APP_HINT_KEY, detectAppHint, type HintSources } from "@/src/appUpdate/hint.ts";

const PACKAGE = "test.example.reader";
const REFERRER = `android-app://${PACKAGE}/`;

function sources(href: string, referrer = "", stored: string | null = null, failing = false) {
  const items = new Map<string, string>();
  if (stored !== null) items.set(APP_HINT_KEY, stored);
  const replaced: string[] = [];
  const storage: HintSources["storage"] = {
    getItem: (key) => {
      if (failing) throw new DOMException("blocked", "SecurityError");
      return items.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (failing) throw new DOMException("blocked", "SecurityError");
      items.set(key, value);
    },
  };
  return {
    src: {
      href,
      referrer,
      storage,
      androidPackage: PACKAGE as string | undefined,
      replaceUrl: (url: string) => {
        replaced.push(url);
      },
    },
    items,
    replaced,
  };
}

describe("app launch hint", () => {
  it("reads ?app=, keeps it for the session and removes it from the address", () => {
    const s = sources("https://reader.example.test/novel/chapters/1?x=1&app=1.1.0#n2");
    expect(detectAppHint(s.src)).toEqual({ version: "1.1.0", code: 10100 });
    expect(s.items.get(APP_HINT_KEY)).toBe("1.1.0");
    expect(s.replaced).toEqual(["/novel/chapters/1?x=1#n2"]);
  });

  it("treats the app's referrer as version 1.0.0", () => {
    const s = sources("https://reader.example.test/", REFERRER);
    expect(detectAppHint(s.src)).toEqual({ version: "1.0.0", code: 10000 });
    expect(s.items.get(APP_HINT_KEY)).toBe("1.0.0");
    expect(s.replaced).toEqual([]);
  });

  it("keeps a stored hint for later pages of the session", () => {
    const s = sources("https://reader.example.test/downloads", "", "1.1.0");
    expect(detectAppHint(s.src)).toEqual({ version: "1.1.0", code: 10100 });
  });

  it("prefers the query over a stored hint, and a stored hint over the referrer", () => {
    expect(detectAppHint(sources("https://r.example.test/?app=1.2.0", REFERRER, "1.1.0").src)?.version).toBe(
      "1.2.0",
    );
    expect(detectAppHint(sources("https://r.example.test/", REFERRER, "1.1.0").src)?.version).toBe("1.1.0");
  });

  it.each(["1.0", "1.0.100", "0.9.0", "01.0.0", "latest", ""])(
    "ignores an invalid version %j but still removes it from the address",
    (bad) => {
      const s = sources(`https://reader.example.test/?app=${encodeURIComponent(bad)}`);
      expect(detectAppHint(s.src)).toBeNull();
      expect(s.items.has(APP_HINT_KEY)).toBe(false);
      expect(s.replaced).toEqual(["/"]);
    },
  );

  it("falls back to the stored hint or the referrer when the query is invalid", () => {
    expect(detectAppHint(sources("https://r.example.test/?app=x", "", "1.1.0").src)?.version).toBe("1.1.0");
    expect(detectAppHint(sources("https://r.example.test/?app=x", REFERRER).src)?.version).toBe("1.0.0");
  });

  it("ignores an invalid stored hint and other referrers", () => {
    expect(detectAppHint(sources("https://r.example.test/", "", "1.0.100").src)).toBeNull();
    expect(
      detectAppHint(sources("https://r.example.test/", "android-app://com.example.other/").src),
    ).toBeNull();
    expect(detectAppHint(sources("https://r.example.test/", "https://r.example.test/").src)).toBeNull();
  });

  it("ignores referrers when no valid package name is configured", () => {
    expect(
      detectAppHint({ ...sources("https://r.example.test/", REFERRER).src, androidPackage: undefined }),
    ).toBeNull();
    // Each malformed name is tested with its own referrer, so only the name check can refuse it. "test-reader"
    // and "test/reader" separate their parts with something other than a dot.
    for (const androidPackage of [
      "",
      "reader",
      "test..reader",
      "test-reader",
      "test/reader",
      "1test.reader",
    ]) {
      const s = sources("https://r.example.test/", `android-app://${androidPackage}/`);
      expect(detectAppHint({ ...s.src, androidPackage }), androidPackage).toBeNull();
    }
  });

  it("trims whitespace around the configured package name, such as a stored value's trailing newline", () => {
    for (const androidPackage of [`${PACKAGE}\n`, `${PACKAGE}\r\n`, `  ${PACKAGE}\t`]) {
      const s = sources("https://r.example.test/", REFERRER);
      expect(detectAppHint({ ...s.src, androidPackage })?.version, JSON.stringify(androidPackage)).toBe(
        "1.0.0",
      );
    }
    // Still checked as a package name once trimmed.
    for (const androidPackage of ["\n", " reader\n", "test..reader\n"]) {
      const s = sources("https://r.example.test/", `android-app://${androidPackage.trim()}/`);
      expect(detectAppHint({ ...s.src, androidPackage }), JSON.stringify(androidPackage)).toBeNull();
    }
  });

  it("matches the configured package exactly", () => {
    expect(detectAppHint(sources("https://r.example.test/", `android-app://${PACKAGE}x/`).src)).toBeNull();
    expect(detectAppHint(sources("https://r.example.test/", `android-app://${PACKAGE}x`).src)).toBeNull();
    expect(detectAppHint(sources("https://r.example.test/", `android-app://${PACKAGE}.x`).src)).toBeNull();
  });

  it("accepts the app's referrer with or without a trailing slash or path", () => {
    for (const referrer of [
      `android-app://${PACKAGE}`,
      `android-app://${PACKAGE}/`,
      `android-app://${PACKAGE}/x`,
    ]) {
      expect(detectAppHint(sources("https://r.example.test/", referrer).src)?.version, referrer).toBe(
        "1.0.0",
      );
    }
  });

  it("still detects the hint when storage is blocked", () => {
    expect(detectAppHint(sources("https://r.example.test/?app=1.1.0", "", null, true).src)?.code).toBe(10100);
    expect(detectAppHint(sources("https://r.example.test/", REFERRER, null, true).src)?.code).toBe(10000);
  });
});
