import { describe, expect, it } from "vitest";
import worker, { type Env } from "./index.ts";

// Stand-in for the assets binding: records that the request reached it.
const env = {
  ASSETS: { fetch: () => Promise.resolve(new Response("app shell", { status: 200 })) },
} as unknown as Env;

describe("worker routing", () => {
  it("answers unknown API paths with a JSON 404, not the app shell", async () => {
    for (const path of ["/api", "/api/", "/api/unknown", "/api/content/x"]) {
      const res = await worker.fetch(new Request(`https://example.test${path}`), env);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("passes non-API paths to the assets layer", async () => {
    const res = await worker.fetch(new Request("https://example.test/some-novel/chapters/1"), env);
    expect(await res.text()).toBe("app shell");
  });

  it("does not treat paths that only start with 'api' as API paths", async () => {
    const res = await worker.fetch(new Request("https://example.test/apiary"), env);
    expect(await res.text()).toBe("app shell");
  });
});
