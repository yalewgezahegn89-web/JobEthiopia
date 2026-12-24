import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const nodeDb = { runtime: "node" };
  return {
    getCloudflareContext: vi.fn(),
    Pool: vi.fn(),
    drizzle: vi.fn(),
    getNodeDb: vi.fn(() => nodeDb),
    nodeModuleLoaded: false,
    nodeDb,
    cloudflareDb: { runtime: "cloudflare" },
    pool: { pool: true },
  };
});

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: mocks.getCloudflareContext,
}));

vi.mock("pg", () => ({ Pool: mocks.Pool }));
vi.mock("drizzle-orm/node-postgres", () => ({ drizzle: mocks.drizzle }));
vi.mock("../index", () => {
  mocks.nodeModuleLoaded = true;
  return { db: mocks.nodeDb, getNodeDb: mocks.getNodeDb };
});

describe("runtime database accessor", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "postgresql://node.invalid/test");
    vi.stubEnv("DATABASE_RUNTIME", "node");
    mocks.getCloudflareContext.mockReset();
    mocks.Pool.mockReset().mockImplementation(() => mocks.pool);
    mocks.drizzle.mockReset().mockReturnValue(mocks.cloudflareDb);
    mocks.getNodeDb.mockClear();
    mocks.nodeModuleLoaded = false;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("does not create a pool or read Cloudflare context when imported", async () => {
    await import("../runtime");
    expect(mocks.Pool).not.toHaveBeenCalled();
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
    expect(mocks.nodeModuleLoaded).toBe(false);
  });

  it("uses the existing Node database singleton in node mode", async () => {
    const { getDb } = await import("../runtime");

    await expect(getDb()).resolves.toBe(mocks.nodeDb);
    expect(mocks.getNodeDb).toHaveBeenCalledTimes(1);
    expect(mocks.Pool).not.toHaveBeenCalled();
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
  });

  it("defaults to Node DATABASE_URL when DATABASE_RUNTIME is unset", async () => {
    vi.stubEnv("DATABASE_RUNTIME", undefined);
    const { getDb } = await import("../runtime");

    await expect(getDb()).resolves.toBe(mocks.nodeDb);
    expect(mocks.getNodeDb).toHaveBeenCalledTimes(1);
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
    expect(mocks.Pool).not.toHaveBeenCalled();
  });

  it("uses Hyperdrive and a request Pool with maxUses 1 in Cloudflare mode", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const secret = "postgresql://hyperdrive.invalid/test?password=supersecret";
    mocks.getCloudflareContext.mockResolvedValue({
      env: { HYPERDRIVE: { connectionString: secret } },
    });

    const { getDb } = await import("../runtime");

    await expect(getDb()).resolves.toBe(mocks.cloudflareDb);
    expect(mocks.getCloudflareContext).toHaveBeenCalledWith({ async: true });
    expect(mocks.Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: secret,
        maxUses: 1,
      }),
    );
    expect(mocks.drizzle).toHaveBeenCalledWith(
      expect.objectContaining({ client: mocks.pool }),
    );
    expect(mocks.nodeModuleLoaded).toBe(false);
  });

  it("creates an isolated pool and connection string per getDb call", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const poolA = { id: "A" };
    const poolB = { id: "B" };
    mocks.Pool
      .mockImplementationOnce(() => poolA)
      .mockImplementationOnce(() => poolB);
    mocks.getCloudflareContext
      .mockResolvedValueOnce({
        env: { HYPERDRIVE: { connectionString: "postgresql://cf-a.invalid/db" } },
      })
      .mockResolvedValueOnce({
        env: { HYPERDRIVE: { connectionString: "postgresql://cf-b.invalid/db" } },
      });
    mocks.drizzle.mockImplementation((config: { client: unknown }) => ({
      client: config.client,
    }));

    const { getDb } = await import("../runtime");
    const [dbA, dbB] = await Promise.all([getDb(), getDb()]);

    expect(dbA).not.toBe(dbB);
    expect(mocks.Pool).toHaveBeenCalledTimes(2);
    expect(mocks.Pool.mock.calls[0][0].connectionString).toBe(
      "postgresql://cf-a.invalid/db",
    );
    expect(mocks.Pool.mock.calls[1][0].connectionString).toBe(
      "postgresql://cf-b.invalid/db",
    );
    expect(mocks.nodeModuleLoaded).toBe(false);
  });

  it("fails closed when Hyperdrive is missing and does not fall back to DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    mocks.getCloudflareContext.mockResolvedValue({ env: {} });

    const { getDb } = await import("../runtime");

    await expect(getDb()).rejects.toThrow(
      "Cloudflare database runtime requires the HYPERDRIVE connectionString binding.",
    );
    expect(mocks.nodeModuleLoaded).toBe(false);
    expect(mocks.Pool).not.toHaveBeenCalled();
  });

  it("fails closed on a blank Hyperdrive connection string", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    mocks.getCloudflareContext.mockResolvedValue({
      env: { HYPERDRIVE: { connectionString: "   " } },
    });

    const { getDb } = await import("../runtime");

    await expect(getDb()).rejects.toThrow(
      "Cloudflare database runtime requires the HYPERDRIVE connectionString binding.",
    );
    expect(mocks.Pool).not.toHaveBeenCalled();
    expect(mocks.nodeModuleLoaded).toBe(false);
  });

  it("redacts context or pool errors so secrets are never printed", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    mocks.getCloudflareContext.mockRejectedValue(
      new Error("failed with postgresql://hyperdrive.invalid/db?password=leak"),
    );

    const { getDb } = await import("../runtime");

    await expect(getDb()).rejects.toThrow(
      "Unable to resolve the Cloudflare database context or Hyperdrive binding.",
    );
    await expect(getDb()).rejects.not.toThrow(/leak|password|hyperdrive\.invalid/);
    expect(mocks.nodeModuleLoaded).toBe(false);
    expect(mocks.Pool).not.toHaveBeenCalled();
  });

  it("rejects invalid runtime configuration", async () => {
    const { getDb } = await import("../runtime");

    vi.stubEnv("DATABASE_RUNTIME", "worker");
    await expect(getDb()).rejects.toThrow("DATABASE_RUNTIME must be explicitly");
    expect(mocks.nodeModuleLoaded).toBe(false);
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
  });

  it("detects Cloudflare Workers when DATABASE_RUNTIME is unset", async () => {
    vi.stubEnv("DATABASE_RUNTIME", undefined);
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    mocks.getCloudflareContext.mockResolvedValue({
      env: {
        HYPERDRIVE: { connectionString: "postgresql://hyperdrive.invalid/test" },
      },
    });

    const { getDb } = await import("../runtime");

    await expect(getDb()).resolves.toBe(mocks.cloudflareDb);
    expect(mocks.getCloudflareContext).toHaveBeenCalledWith({ async: true });
    expect(mocks.nodeModuleLoaded).toBe(false);
  });

  it("fails closed when the synchronous db facade is used in Cloudflare mode", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const real = await vi.importActual<typeof import("../index")>("../index");
    vi.doMock("../index", () => real);

    const { db } = await import("../index");
    expect(() => db.transaction).toThrow(
      'Cloudflare runtime requires await getDb() from "@/db/runtime"',
    );
    expect(mocks.Pool).not.toHaveBeenCalled();
  });
});
