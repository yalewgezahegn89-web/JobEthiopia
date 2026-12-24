import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getDb: vi.fn(),
  recordDbProbe: vi.fn(),
}));

vi.mock("@/db/runtime", () => ({
  getDb: (...args: unknown[]) => mocks.getDb(...args),
}));

vi.mock("../dbMetrics", () => ({
  recordDbProbe: (...args: unknown[]) => mocks.recordDbProbe(...args),
}));

import { checkDatabaseReadiness, checkDatabaseReadinessDetailed, READINESS_TIMEOUT_MS } from "../health";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.getDb.mockResolvedValue({ execute: (...args: unknown[]) => mocks.execute(...args) });
  mocks.execute.mockResolvedValue({ rows: [{ "?column?": 1 }] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkDatabaseReadinessDetailed", () => {
  it("uses the async database runtime and reports a successful probe", async () => {
    const result = await checkDatabaseReadinessDetailed(50);

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(result.ready).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(mocks.recordDbProbe).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, durationMs: result.durationMs }),
    );
  });

  it("works when the async runtime resolves a Cloudflare-style db object", async () => {
    const cloudflareDb = { execute: vi.fn().mockResolvedValue({ rows: [] }) };
    mocks.getDb.mockResolvedValue(cloudflareDb);

    const result = await checkDatabaseReadinessDetailed(50);

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(cloudflareDb.execute).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ ready: true }));
  });

  it("reports failure without throwing when the async runtime probe errors", async () => {
    mocks.execute.mockRejectedValue(new Error("db unavailable"));

    const result = await checkDatabaseReadinessDetailed(50);

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(result.ready).toBe(false);
    expect(mocks.recordDbProbe).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, durationMs: result.durationMs }),
    );
  });

  it("reports failure when the async runtime cannot be resolved", async () => {
    mocks.getDb.mockRejectedValue(new Error("missing hyperdrive binding"));

    const result = await checkDatabaseReadinessDetailed(50);

    expect(result.ready).toBe(false);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.recordDbProbe).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false }),
    );
  });
});

describe("checkDatabaseReadiness", () => {
  it("returns boolean readiness using the async runtime", async () => {
    await expect(checkDatabaseReadiness(50)).resolves.toBe(true);
    expect(mocks.getDb).toHaveBeenCalledTimes(1);
  });
});

describe("READINESS_TIMEOUT_MS", () => {
  it("keeps the default timeout constant", () => {
    expect(READINESS_TIMEOUT_MS).toBe(3_000);
  });
});
