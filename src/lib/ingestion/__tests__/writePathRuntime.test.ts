import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  txFindFirst: vi.fn(),
  txInsertReturning: vi.fn(),
  txUpdateWhere: vi.fn(),
  txSelectLimit: vi.fn(),
}));

function makeTx() {
  return {
    query: {
      jobSources: { findFirst: (...args: unknown[]) => mocks.txFindFirst(...args) },
    },
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: (...args: unknown[]) => mocks.txInsertReturning(...args),
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: (...args: unknown[]) => mocks.txUpdateWhere(...args),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: (...args: unknown[]) => mocks.txSelectLimit(...args),
        }),
      }),
    }),
  };
}

vi.mock("@/db/runtime", () => ({
  getDb: (...args: unknown[]) => mocks.getDb(...args),
}));

vi.mock("../../dedup/canonicalUrl", () => ({
  canonicalizeUrl: (u: string | null) => u,
}));

import { createJobSource } from "../createJobSource";
import { updateLastSeenAt } from "../updateLastSeenAt";

beforeEach(() => {
  vi.clearAllMocks();
  const tx = makeTx();
  mocks.getDb.mockResolvedValue({
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(tx),
    update: () => ({ set: () => ({ where: (...args: unknown[]) => mocks.txUpdateWhere(...args) }) }),
  });
  mocks.txFindFirst.mockResolvedValue(null);
  mocks.txInsertReturning.mockResolvedValue([{ id: "js-1" }]);
  mocks.txUpdateWhere.mockResolvedValue([]);
});

describe("ingestion write-path helpers use async DB runtime", () => {
  it("createJobSource uses getDb() and returns created linkage id", async () => {
    const id = await createJobSource({
      jobId: "job-1",
      sourceId: "src-1",
      sourceUrl: "https://example.com/job/1",
      externalId: "ext-1",
      rawHash: "hash-1",
    });

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(id).toBe("js-1");
  });

  it("createJobSource returns existing linkage without inserting", async () => {
    mocks.txFindFirst.mockResolvedValue({ id: "js-existing" });

    const id = await createJobSource({
      jobId: "job-1",
      sourceId: "src-1",
      sourceUrl: null,
      externalId: null,
      rawHash: "hash-1",
    });

    expect(id).toBe("js-existing");
    expect(mocks.txInsertReturning).not.toHaveBeenCalled();
  });

  it("updateLastSeenAt uses getDb()", async () => {
    await updateLastSeenAt("js-1");

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(mocks.txUpdateWhere).toHaveBeenCalledTimes(1);
  });
});
