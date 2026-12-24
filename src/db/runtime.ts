import * as schema from "./schema";
import type { RuntimeDatabase } from "./index";

const DATABASE_RUNTIME_ERROR =
  'DATABASE_RUNTIME must be explicitly set to "node" or "cloudflare".';
const HYPERDRIVE_BINDING_ERROR =
  "Cloudflare database runtime requires the HYPERDRIVE connectionString binding.";
const CLOUDFLARE_CONTEXT_ERROR =
  "Unable to resolve the Cloudflare database context or Hyperdrive binding.";

// Set by the OpenNext workerd entrypoint via AsyncLocalStorage.
const CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

/**
 * Detects the Cloudflare Workers runtime without invoking any Cloudflare API.
 *
 * `DATABASE_RUNTIME` is authoritative when set. When it is unset, a Worker is
 * recognized from its `navigator.userAgent` or the injected OpenNext context;
 * everything else uses the Node.js runtime and `DATABASE_URL`.
 */
export function isCloudflareRuntime(): boolean {
  const runtime = process.env.DATABASE_RUNTIME;
  if (runtime === "cloudflare") return true;
  if (runtime === "node") return false;
  if (runtime !== undefined) return false;

  if (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  ) {
    return true;
  }

  return (
    (globalThis as Record<symbol, unknown>)[CLOUDFLARE_CONTEXT_SYMBOL] != null
  );
}

/**
 * Resolves the database for the configured server runtime.
 *
 * The Cloudflare path never falls back to `DATABASE_URL` when its context or
 * Hyperdrive binding is missing. The Node database module and the Cloudflare
 * context are both loaded lazily, never during module initialization.
 *
 * Cloudflare uses a request-scoped `pg.Pool` with `maxUses: 1`: every checked
 * out client (including the single client used by a transaction) is ended and
 * released after one use, so no connection or pool state is shared across
 * Worker requests.
 */
export async function getDb(): Promise<RuntimeDatabase> {
  const runtime = process.env.DATABASE_RUNTIME;
  if (runtime !== undefined && runtime !== "node" && runtime !== "cloudflare") {
    throw new Error(DATABASE_RUNTIME_ERROR);
  }

  if (!isCloudflareRuntime()) {
    const { getNodeDb } = await import("./index");
    return getNodeDb();
  }

  try {
    const [{ getCloudflareContext }, { Pool }, { drizzle }] =
      await Promise.all([
        import("@opennextjs/cloudflare"),
        import("pg"),
        import("drizzle-orm/node-postgres"),
      ]);

    const { env } = await getCloudflareContext({ async: true });
    const hyperdrive = (
      env as unknown as { HYPERDRIVE?: { connectionString?: unknown } }
    ).HYPERDRIVE;
    const connectionString = hyperdrive?.connectionString;

    if (
      typeof connectionString !== "string" ||
      connectionString.trim().length === 0
    ) {
      throw new Error(HYPERDRIVE_BINDING_ERROR);
    }

    const pool = new Pool({
      connectionString,
      maxUses: 1,
      max: 10,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 1_000,
    });

    return drizzle({ client: pool, schema }) as RuntimeDatabase;
  } catch (error) {
    if (error instanceof Error && error.message === HYPERDRIVE_BINDING_ERROR) {
      throw error;
    }
    // Do not wrap the original error as `cause`: underlying adapter errors may
    // include binding values or connection strings.
    throw new Error(CLOUDFLARE_CONTEXT_ERROR);
  }
}

export type { RuntimeDatabase };
