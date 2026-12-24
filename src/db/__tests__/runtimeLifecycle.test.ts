import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { Client, Pool } from "pg";

const mocks = vi.hoisted(() => ({
  getCloudflareContext: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: mocks.getCloudflareContext,
}));

const requestStore = new AsyncLocalStorage<{ connectionString: string }>();
const realPoolConnect = Pool.prototype.connect;

type QueryLogEntry = { client: number | undefined; text: string };
let queryLog: QueryLogEntry[] = [];
let clientIds: WeakMap<object, number>;
let nextClientId = 0;
let endedClients = 0;
let capturedPools: Set<Pool>;

function statementText(query: unknown): string {
  if (typeof query === "string") return query;
  if (query && typeof query === "object" && "text" in query) {
    return String((query as { text: unknown }).text);
  }
  return "";
}

function runInRequest<T>(connectionString: string, fn: () => Promise<T>): Promise<T> {
  return requestStore.run({ connectionString }, fn);
}

async function closeCapturedPools(): Promise<void> {
  const pools = [...capturedPools];
  capturedPools.clear();
  await Promise.all(pools.map((pool) => pool.end()));
}

describe("runtime database lifecycle", () => {
  beforeEach(() => {
    queryLog = [];
    clientIds = new WeakMap();
    nextClientId = 0;
    endedClients = 0;
    capturedPools = new Set();

    vi.stubEnv("DATABASE_URL", "postgresql://node.invalid/db");
    vi.stubEnv("DATABASE_RUNTIME", "node");
    mocks.getCloudflareContext.mockReset();
    mocks.getCloudflareContext.mockImplementation(async () => ({
      env: {
        HYPERDRIVE: {
          connectionString: requestStore.getStore()?.connectionString,
        },
      },
    }));

    vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client,
      callback?: (err?: Error | null) => void,
    ) {
      clientIds.set(this, ++nextClientId);
      if (typeof callback === "function") {
        queueMicrotask(() => callback(null));
        return undefined;
      }
      return Promise.resolve();
    } as typeof Client.prototype.connect);

    vi.spyOn(Client.prototype, "query").mockImplementation(function (
      this: Client,
      query: unknown,
      valuesOrCallback?: unknown,
      maybeCallback?: unknown,
    ) {
      const text = statementText(query);
      queryLog.push({ client: clientIds.get(this), text });
      const command = text.toUpperCase();
      const result =
        command === "BEGIN" || command === "COMMIT" || command === "ROLLBACK"
          ? { command, rows: [], rowCount: 0 }
          : { command: "SELECT", rows: [{ value: 1 }], rowCount: 1 };

      const callback =
        typeof valuesOrCallback === "function"
          ? valuesOrCallback
          : typeof maybeCallback === "function"
            ? maybeCallback
            : undefined;
      if (typeof callback === "function") {
        (callback as (err: null, res: unknown) => void)(null, result);
        return undefined;
      }
      return Promise.resolve(result);
    } as typeof Client.prototype.query);

    vi.spyOn(Client.prototype, "end").mockImplementation(function (
      callback?: (err?: Error | null) => void,
    ) {
      endedClients += 1;
      if (typeof callback === "function") {
        queueMicrotask(() => callback(null));
        return undefined;
      }
      return Promise.resolve();
    } as typeof Client.prototype.end);

    vi.spyOn(Pool.prototype, "connect").mockImplementation(function (
      this: Pool,
      callback?: (err: Error | null, client?: Client) => void,
    ) {
      capturedPools.add(this);
      return realPoolConnect.call(this, callback as never) as never;
    } as typeof Pool.prototype.connect);
  });

  afterEach(async () => {
    await closeCapturedPools();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("executes Node queries against DATABASE_URL with the existing pool config", async () => {
    const { getDb } = await import("../runtime");

    const db = await getDb();
    const result = await db.execute(sql`select 1 as value`);

    expect(result.rows).toEqual([{ value: 1 }]);
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
    expect(capturedPools.size).toBe(1);
    const [pool] = [...capturedPools];
    expect(pool.options.connectionString).toBe("postgresql://node.invalid/db");
    expect(pool.options.max).toBe(10);
    expect(queryLog).toHaveLength(1);
    expect(queryLog[0].text).toContain("select 1 as value");
  });

  it("executes Cloudflare queries via Hyperdrive and ends the client on release", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const { getDb } = await import("../runtime");

    await runInRequest("postgresql://hyperdrive.invalid/db", async () => {
      const db = await getDb();
      const result = await db.execute(sql`select 1 as value`);

      expect(result.rows).toEqual([{ value: 1 }]);
    });

    expect(mocks.getCloudflareContext).toHaveBeenCalledWith({ async: true });
    expect(capturedPools.size).toBe(1);
    const [pool] = [...capturedPools];
    expect(pool.options.connectionString).toBe(
      "postgresql://hyperdrive.invalid/db",
    );
    expect(pool.options.maxUses).toBe(1);
    expect(queryLog).toHaveLength(1);
    expect(endedClients).toBe(1);
    expect(pool.totalCount).toBe(0);
    expect(pool.idleCount).toBe(0);
  });

  it("uses a single client for every statement in a Cloudflare transaction and ends it on commit", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const { getDb } = await import("../runtime");

    await runInRequest("postgresql://hyperdrive.invalid/db", async () => {
      const db = await getDb();
      await db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        await tx.execute(sql`select 2`);
      });
    });

    expect(queryLog.map((entry) => entry.text.toUpperCase())).toEqual([
      "BEGIN",
      expect.stringContaining("SELECT 1"),
      expect.stringContaining("SELECT 2"),
      "COMMIT",
    ]);
    expect(new Set(queryLog.map((entry) => entry.client)).size).toBe(1);
    expect(endedClients).toBe(1);
    expect([...capturedPools][0].idleCount).toBe(0);
  });

  it("rolls back on the same client and releases it when a Cloudflare transaction fails", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const { getDb } = await import("../runtime");

    await expect(
      runInRequest("postgresql://hyperdrive.invalid/db", async () => {
        const db = await getDb();
        await db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          throw new Error("transaction failed");
        });
      }),
    ).rejects.toThrow("transaction failed");

    expect(queryLog.map((entry) => entry.text.toUpperCase())).toEqual([
      "BEGIN",
      expect.stringContaining("SELECT 1"),
      "ROLLBACK",
    ]);
    expect(new Set(queryLog.map((entry) => entry.client)).size).toBe(1);
    expect(endedClients).toBe(1);
    expect([...capturedPools][0].idleCount).toBe(0);
  });

  it("isolates concurrent Cloudflare requests with separate bindings, pools, and clients", async () => {
    vi.stubEnv("DATABASE_RUNTIME", "cloudflare");
    const { getDb } = await import("../runtime");

    await Promise.all([
      runInRequest("postgresql://hyperdrive-a.invalid/db", async () => {
        const db = await getDb();
        await db.execute(sql`select 'a'`);
      }),
      runInRequest("postgresql://hyperdrive-b.invalid/db", async () => {
        const db = await getDb();
        await db.execute(sql`select 'b'`);
      }),
    ]);

    expect(mocks.getCloudflareContext).toHaveBeenCalledTimes(2);
    expect(capturedPools.size).toBe(2);
    const connectionStrings = [...capturedPools]
      .map((pool) => pool.options.connectionString)
      .sort();
    expect(connectionStrings).toEqual([
      "postgresql://hyperdrive-a.invalid/db",
      "postgresql://hyperdrive-b.invalid/db",
    ]);
    expect(queryLog).toHaveLength(2);
    expect(queryLog[0].client).not.toBe(queryLog[1].client);
    expect(endedClients).toBe(2);
    for (const pool of capturedPools) {
      expect(pool.totalCount).toBe(0);
      expect(pool.idleCount).toBe(0);
    }
  });
});
