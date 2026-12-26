import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockGetCloudflareContext = vi.fn();
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: (...args: unknown[]) => mockGetCloudflareContext(...args),
}));

import {
  checkInternalRouteKey,
  INTERNAL_AUTH_HEADER,
  INTERNAL_AUTH_FALLBACK_ENV,
} from "../internalKey";

const SHARED_KEY = "shared-maintenance-key-abc";
const ROUTE = "/api/internal/ingestion/run";

function makeRequest(key?: string): Request {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers[INTERNAL_AUTH_HEADER] = key;
  return new Request(`https://jobs.example.com${ROUTE}`, {
    method: "POST",
    headers,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: no Cloudflare request context (Node/tests) -> fallback to process.env.
  mockGetCloudflareContext.mockImplementation(() => {
    throw new Error("no cloudflare context");
  });
  vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, SHARED_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("checkInternalRouteKey", () => {
  it("accepts the correct fallback key", async () => {
    const result = await checkInternalRouteKey(makeRequest(SHARED_KEY), {
      route: ROUTE,
    });
    expect(result).toEqual({ ok: true });
  });

  it("rejects a missing header with 401 Unauthorized", async () => {
    const result = await checkInternalRouteKey(makeRequest(undefined), {
      route: ROUTE,
    });
    expect(result).toEqual({ ok: false, status: 401, message: "Unauthorized" });
  });

  it("rejects a wrong key with 401 Unauthorized (non-enumerating)", async () => {
    const result = await checkInternalRouteKey(makeRequest("wrong-key"), {
      route: ROUTE,
    });
    expect(result).toEqual({ ok: false, status: 401, message: "Unauthorized" });
  });

  it("rejects keys of different lengths with 401", async () => {
    const result = await checkInternalRouteKey(makeRequest("a"), {
      route: ROUTE,
    });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ status: 401 });
  });

  it("returns 500 Server configuration error when no key is configured", async () => {
    vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "");
    const result = await checkInternalRouteKey(makeRequest("any-key"), {
      route: ROUTE,
    });
    expect(result).toEqual({
      ok: false,
      status: 500,
      message: "Server configuration error",
    });
  });

  it("uses a route-dedicated key when set", async () => {
    vi.stubEnv("INTERNAL_INGESTION_API_KEY", "dedicated-ingestion-key");
    const good = await checkInternalRouteKey(makeRequest("dedicated-ingestion-key"), {
      route: ROUTE,
      keyEnvVar: "INTERNAL_INGESTION_API_KEY",
    });
    expect(good.ok).toBe(true);

    const bad = await checkInternalRouteKey(makeRequest(SHARED_KEY), {
      route: ROUTE,
      keyEnvVar: "INTERNAL_INGESTION_API_KEY",
    });
    expect(bad.ok).toBe(false);
  });

  it("falls back to the shared key when a dedicated key is unset", async () => {
    delete process.env.INTERNAL_INGESTION_API_KEY;
    const result = await checkInternalRouteKey(makeRequest(SHARED_KEY), {
      route: ROUTE,
      keyEnvVar: "INTERNAL_INGESTION_API_KEY",
    });
    expect(result.ok).toBe(true);
  });

  it("falls back to the shared key when a dedicated key is blank", async () => {
    vi.stubEnv("INTERNAL_INGESTION_API_KEY", "");
    const result = await checkInternalRouteKey(makeRequest(SHARED_KEY), {
      route: ROUTE,
      keyEnvVar: "INTERNAL_INGESTION_API_KEY",
    });
    expect(result.ok).toBe(true);
  });

  it("falls back to the shared key when a dedicated key is whitespace-only", async () => {
    vi.stubEnv("INTERNAL_INGESTION_API_KEY", "   ");
    const result = await checkInternalRouteKey(makeRequest(SHARED_KEY), {
      route: ROUTE,
      keyEnvVar: "INTERNAL_INGESTION_API_KEY",
    });
    expect(result.ok).toBe(true);
  });

  it("does not accept a blank or whitespace-only provided key", async () => {
    expect(
      await checkInternalRouteKey(makeRequest(""), { route: ROUTE }),
    ).toMatchObject({ ok: false, status: 401 });

    expect(
      await checkInternalRouteKey(makeRequest("   "), { route: ROUTE }),
    ).toMatchObject({ ok: false, status: 401 });
  });

  it("treats a whitespace-only fallback key as unconfigured", async () => {
    vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "   ");
    const result = await checkInternalRouteKey(makeRequest("any-key"), {
      route: ROUTE,
    });
    expect(result).toEqual({
      ok: false,
      status: 500,
      message: "Server configuration error",
    });
  });

  it("never returns or logs the key material", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await checkInternalRouteKey(makeRequest("wrong-key"), {
        route: ROUTE,
      });
      expect(result.ok).toBe(false);

      const records = warnSpy.mock.calls.map(([arg]) => JSON.parse(arg as string));
      expect(records).toHaveLength(1);
      expect(records[0].event).toBe("internal_route_auth_rejected");
      expect(records[0].route).toBe(ROUTE);
      expect(records[0].status).toBe(401);
      expect(records[0].errorCode).toBe("AUTH_FAILED");
      const raw = JSON.stringify(records);
      expect(raw).not.toContain("wrong-key");
      expect(raw).not.toContain(SHARED_KEY);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("logs AUTH_CONFIG_MISSING when no key is configured", async () => {
    vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await checkInternalRouteKey(makeRequest("any-key"), { route: ROUTE });
      const records = warnSpy.mock.calls.map(([arg]) => JSON.parse(arg as string));
      expect(records[0].errorCode).toBe("AUTH_CONFIG_MISSING");
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe("Cloudflare runtime env binding resolution", () => {
    it("prefers Cloudflare dedicated binding over a different process.env value", async () => {
      vi.stubEnv("INTERNAL_INGESTION_API_KEY", "stale-process-key");
      mockGetCloudflareContext.mockReturnValue({
        env: { INTERNAL_INGESTION_API_KEY: "live-cloudflare-key" },
        ctx: {},
        cf: undefined,
      });

      const good = await checkInternalRouteKey(makeRequest("live-cloudflare-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(good).toEqual({ ok: true });
    });

    it("rejects a stale process.env value when a different Cloudflare binding exists", async () => {
      vi.stubEnv("INTERNAL_INGESTION_API_KEY", "stale-process-key");
      mockGetCloudflareContext.mockReturnValue({
        env: { INTERNAL_INGESTION_API_KEY: "live-cloudflare-key" },
        ctx: {},
        cf: undefined,
      });

      const bad = await checkInternalRouteKey(makeRequest("stale-process-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(bad).toEqual({ ok: false, status: 401, message: "Unauthorized" });
    });

    it("uses Cloudflare MAINTENANCE_API_KEY as fallback when no dedicated key is configured", async () => {
      vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "stale-shared-process-key");
      mockGetCloudflareContext.mockReturnValue({
        env: { MAINTENANCE_API_KEY: "live-shared-cloudflare-key" },
        ctx: {},
        cf: undefined,
      });

      const good = await checkInternalRouteKey(makeRequest("live-shared-cloudflare-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(good).toEqual({ ok: true });

      const stale = await checkInternalRouteKey(makeRequest("stale-shared-process-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(stale).toEqual({ ok: false, status: 401, message: "Unauthorized" });
    });

    it("falls back to process.env when getCloudflareContext() throws", async () => {
      mockGetCloudflareContext.mockImplementation(() => {
        throw new Error("no cloudflare context");
      });
      vi.stubEnv("INTERNAL_INGESTION_API_KEY", "process-only-key");

      const result = await checkInternalRouteKey(makeRequest("process-only-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(result).toEqual({ ok: true });
    });

    it("falls back to process.env when a Cloudflare binding is missing or non-string", async () => {
      vi.stubEnv("INTERNAL_INGESTION_API_KEY", "process-fallback-key");
      mockGetCloudflareContext.mockReturnValue({
        env: { INTERNAL_INGESTION_API_KEY: 12345 },
        ctx: {},
        cf: undefined,
      });

      const nonString = await checkInternalRouteKey(makeRequest("process-fallback-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(nonString).toEqual({ ok: true });

      mockGetCloudflareContext.mockReturnValue({
        env: {},
        ctx: {},
        cf: undefined,
      });

      const missing = await checkInternalRouteKey(makeRequest("process-fallback-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(missing).toEqual({ ok: true });
    });

    it("treats a blank/whitespace Cloudflare dedicated key as unset and allows configured fallback key", async () => {
      vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "stale-process-fallback");
      mockGetCloudflareContext.mockReturnValue({
        env: {
          INTERNAL_INGESTION_API_KEY: "   ",
          MAINTENANCE_API_KEY: "live-cloudflare-fallback",
        },
        ctx: {},
        cf: undefined,
      });

      const result = await checkInternalRouteKey(makeRequest("live-cloudflare-fallback"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(result).toEqual({ ok: true });

      const staleFallback = await checkInternalRouteKey(makeRequest("stale-process-fallback"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(staleFallback).toEqual({ ok: false, status: 401, message: "Unauthorized" });
    });

    it("keeps constant-time mismatch/missing-key/error behavior with Cloudflare bindings", async () => {
      mockGetCloudflareContext.mockReturnValue({
        env: { INTERNAL_INGESTION_API_KEY: "live-cloudflare-key" },
        ctx: {},
        cf: undefined,
      });

      const missing = await checkInternalRouteKey(makeRequest(undefined), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(missing).toEqual({ ok: false, status: 401, message: "Unauthorized" });

      const wrong = await checkInternalRouteKey(makeRequest("wrong-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(wrong).toEqual({ ok: false, status: 401, message: "Unauthorized" });

      const wrongLength = await checkInternalRouteKey(makeRequest("x"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(wrongLength).toEqual({ ok: false, status: 401, message: "Unauthorized" });

      mockGetCloudflareContext.mockReturnValue({ env: {}, ctx: {}, cf: undefined });
      vi.stubEnv(INTERNAL_AUTH_FALLBACK_ENV, "");
      const configMissing = await checkInternalRouteKey(makeRequest("any-key"), {
        route: ROUTE,
        keyEnvVar: "INTERNAL_INGESTION_API_KEY",
      });
      expect(configMissing).toEqual({
        ok: false,
        status: 500,
        message: "Server configuration error",
      });
    });
  });
});