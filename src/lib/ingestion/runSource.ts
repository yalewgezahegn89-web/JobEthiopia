import { eq } from "drizzle-orm";
import { getDb } from "@/db/runtime";
import { sources } from "@/db/schema/sources";
import { ingestJobs } from "@/lib/ingestion/batch";
import { autoPublishIngestedJob } from "@/lib/ingestion/autoPublish";
import {
  getAdapterForSourceRecord,
  type SourceAdapter,
} from "@/lib/sources/adapters";
import {
  recordSuccessfulCheck,
  recordFailedCheck,
  isSourceDueForCheck,
  autoDeactivateIfUnhealthy,
} from "@/lib/sources/health";
import { logInfo, logWarn } from "@/lib/observability/logger";
import { isFacebookIngestionEnabled } from "@/lib/facebook/config";
import {
  flagFacebookChangedJobs,
  flagFacebookReviewItems,
  reconcileFacebookObserved,
} from "@/lib/ingestion/facebookSync";
import {
  getSelectionLimit,
  isSourceDueAt,
  selectEligibleDueSources,
} from "@/lib/ingestion/selection";

export type SourceRunStatus = "SUCCEEDED" | "FAILED" | "SKIPPED";

export interface SourceRunResult {
  sourceId: string;
  status: SourceRunStatus;
  reason: string | null;
  total: number;
  created: number;
  updated: number;
  duplicate: number;
  linked: number;
  possibleDuplicate: number;
  failed: number;
  durationMs: number;
  /** True when this attempt auto-deactivated the source (failure threshold). */
  deactivated: boolean;
}

/**
 * Aggregate counters for one whole ingestion run (Phase 16 Batch 2).
 *
 * `checked/succeeded/failed/skipped` remain the stable response contract; the
 * added fields are additive and feed the audit metadata, the structured run
 * log and the in-process ingestion metrics. No schema change is involved.
 */
export interface SourcesIngestionResult {
  checked: number;
  succeeded: number;
  failed: number;
  skipped: number;
  jobsReceived: number;
  jobsCreated: number;
  jobsUpdated: number;
  duplicates: number;
  failedRecords: number;
  autoDeactivatedSources: number;
}

function zeroAggregates(): Pick<
  SourcesIngestionResult,
  | "jobsReceived"
  | "jobsCreated"
  | "jobsUpdated"
  | "duplicates"
  | "failedRecords"
  | "autoDeactivatedSources"
> {
  return {
    jobsReceived: 0,
    jobsCreated: 0,
    jobsUpdated: 0,
    duplicates: 0,
    failedRecords: 0,
    autoDeactivatedSources: 0,
  };
}

function zeroCounts(): Pick<
  SourceRunResult,
  | "total"
  | "created"
  | "updated"
  | "duplicate"
  | "linked"
  | "possibleDuplicate"
  | "failed"
> {
  return {
    total: 0,
    created: 0,
    updated: 0,
    duplicate: 0,
    linked: 0,
    possibleDuplicate: 0,
    failed: 0,
  };
}

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

async function recordFailedCheckSafe(
  sourceId: string,
  message: string,
): Promise<boolean> {
  try {
    await recordFailedCheck(sourceId, message);
  } catch {
    // Health recording must never fail an ingestion run.
  }
  // Auto-deactivate sources that exceed the failure threshold (best-effort).
  try {
    return (await autoDeactivateIfUnhealthy(sourceId)) === true;
  } catch {
    return false;
  }
}

async function recordSuccessfulCheckSafe(sourceId: string): Promise<void> {
  try {
    await recordSuccessfulCheck(sourceId);
  } catch {
    // Health recording must never fail an ingestion run.
  }
}

type SuccessfulFetch = Extract<
  Awaited<ReturnType<SourceAdapter["fetchJobs"]>>,
  { success: true }
>;

/**
 * Facebook-only reconciliation. Best-effort: a bookkeeping failure must not
 * fail an otherwise successful ingestion run.
 */
async function applyFacebookBookkeeping(
  sourceId: string,
  sourceType: string,
  fetch: SuccessfulFetch,
): Promise<void> {
  if (sourceType !== "FACEBOOK") return;

  try {
    const reviewItems = fetch.metadata?.reviewItems ?? [];
    if (reviewItems.length > 0) {
      await flagFacebookReviewItems(sourceId, reviewItems);
    }
  } catch (err: unknown) {
    logWarn("facebook_review_flagging_failed", {
      sourceId,
      reason: errorMessage(err),
    });
  }

  try {
    const observedExternalIds = fetch.metadata?.observedExternalIds ?? [];
    if (observedExternalIds.length > 0) {
      await reconcileFacebookObserved(sourceId, observedExternalIds);
    }
  } catch (err: unknown) {
    logWarn("facebook_reconciliation_failed", {
      sourceId,
      reason: errorMessage(err),
    });
  }
}

async function flagChangedFacebookJobs(
  sourceType: string,
  updatedJobIds: string[],
): Promise<void> {
  if (sourceType !== "FACEBOOK" || updatedJobIds.length === 0) return;
  try {
    await flagFacebookChangedJobs(updatedJobIds);
  } catch {
    // Best-effort review flagging.
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "Connection failed";
}

/**
 * Runs automated ingestion for a single source.
 *
 * Delegates to the source's adapter (by sourceType), then feeds the fetched
 * listings through the existing batch ingestion pipeline. Health is recorded
 * after each attempt — success keeps `lastSuccessfulCheck` fresh, failures
 * increment `consecutiveFailures` and store the error. Imports never publish:
 * the pipeline only ever creates DRAFT/PENDING rows.
 *
 * This function does NOT write audit events — the caller (the internal run
 * endpoint) owns audit logging for the whole run.
 *
 * @param sourceId - The ID of the source to fetch from
 * @returns The per-source run summary
 */
export async function runSourceIngestion(
  sourceId: string,
): Promise<SourceRunResult> {
  const start = performance.now();
  const db = await getDb();

  const source = await db.query.sources.findFirst({
    where: eq(sources.id, sourceId),
    columns: {
      id: true,
      name: true,
      sourceType: true,
      baseUrl: true,
      isActive: true,
    },
  });

  if (!source) {
    return {
      sourceId,
      status: "FAILED",
      reason: "Source not found",
      ...zeroCounts(),
      durationMs: 0,
      deactivated: false,
    };
  }

  if (!source.isActive) {
    return {
      sourceId,
      status: "SKIPPED",
      reason: "Source is inactive",
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated: false,
    };
  }

  if (source.sourceType === "FACEBOOK" && !isFacebookIngestionEnabled()) {
    return {
      sourceId,
      status: "SKIPPED",
      reason: "Facebook ingestion is disabled",
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated: false,
    };
  }

  const adapter = getAdapterForSourceRecord(source);
  if (!adapter) {
    return {
      sourceId,
      status: "SKIPPED",
      reason: `Unsupported source type: ${source.sourceType}`,
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated: false,
    };
  }

  let fetch;
  try {
    fetch = await adapter.fetchJobs(sourceId);
  } catch (err: unknown) {
    const message = errorMessage(err);
    const deactivated = await recordFailedCheckSafe(sourceId, message);
    logWarn("ingestion_source_fetch_failed", {
      sourceId,
      reason: message,
    });
    return {
      sourceId,
      status: "FAILED",
      reason: message,
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated,
    };
  }

  if (!fetch.success) {
    const deactivated = await recordFailedCheckSafe(sourceId, fetch.error);
    logWarn("ingestion_source_fetch_failed", {
      sourceId,
      reason: fetch.error,
    });
    return {
      sourceId,
      status: "FAILED",
      reason: fetch.error,
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated,
    };
  }

  if (fetch.jobs.length === 0) {
    await applyFacebookBookkeeping(sourceId, source.sourceType, fetch);
    await recordSuccessfulCheckSafe(sourceId);
    return {
      sourceId,
      status: "SUCCEEDED",
      reason: null,
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated: false,
    };
  }

  try {
    const result = await ingestJobs({ sourceId, jobs: fetch.jobs });

    const updatedJobIds = result.items
      .filter((item) => item.outcome === "UPDATED" && item.jobId)
      .map((item) => item.jobId as string);
    await applyFacebookBookkeeping(sourceId, source.sourceType, fetch);
    await flagChangedFacebookJobs(source.sourceType, updatedJobIds);

    let autoPublished = 0;
    for (const item of result.items) {
      if (item.outcome !== "CREATED" || !item.jobId) continue;
      try {
        const publication = await autoPublishIngestedJob(
          item.jobId,
          sourceId,
        );
        if (publication.published) autoPublished += 1;
      } catch (err: unknown) {
        // Auto-publication must never fail ingestion or health recording.
        logWarn("ingestion_auto_publish_failed", {
          sourceId,
          jobId: item.jobId,
          reason: errorMessage(err),
        });
      }
    }

    logInfo("ingestion_source_completed", {
      sourceId,
      total: result.summary.total,
      created: result.summary.created,
      updated: result.summary.updated,
      duplicate: result.summary.duplicate,
      linked: result.summary.linked,
      possibleDuplicate: result.summary.possibleDuplicate,
      failed: result.summary.failed,
      autoPublished,
      durationMs: elapsedMs(start),
    });
    return {
      sourceId,
      status: "SUCCEEDED",
      reason: null,
      total: result.summary.total,
      created: result.summary.created,
      updated: result.summary.updated,
      duplicate: result.summary.duplicate,
      linked: result.summary.linked,
      possibleDuplicate: result.summary.possibleDuplicate,
      failed: result.summary.failed,
      durationMs: elapsedMs(start),
      deactivated: false,
    };
  } catch (err: unknown) {
    const message = errorMessage(err);
    const deactivated = await recordFailedCheckSafe(sourceId, message);
    logWarn("ingestion_source_failed", {
      sourceId,
      reason: message,
      durationMs: elapsedMs(start),
    });
    return {
      sourceId,
      status: "FAILED",
      reason: message,
      ...zeroCounts(),
      durationMs: elapsedMs(start),
      deactivated,
    };
  }
}

/**
 * Explicit runtime marker for the bounded Worker sweep. Operators supply
 * `INGESTION_RUNTIME=cloudflare` as a plain environment variable/binding on the
 * deployed Worker; `node` is accepted for clarity and everything else is
 * ignored. This is the reliable path when `global_navigator` is disabled or a
 * compatibility date predates its default enablement.
 */
export const INGESTION_RUNTIME_ENV = "INGESTION_RUNTIME";

export function detectRuntimeName(): "cloudflare" | "node" {
  try {
    const marker =
      typeof process !== "undefined"
        ? process.env?.[INGESTION_RUNTIME_ENV]?.trim().toLowerCase()
        : undefined;
    if (marker === "cloudflare") return "cloudflare";
    if (marker === "node") return "node";
  } catch {
    // ignore unavailable environment bindings
  }

  try {
    const nav = (globalThis as unknown as { navigator?: { userAgent?: string } })
      .navigator;
    if (nav?.userAgent === "Cloudflare-Workers") return "cloudflare";
  } catch {
    // ignore missing global navigator
  }

  return "node";
}

/**
 * Runs automated ingestion for all sources currently due for a check.
 *
 * Selection is delegated to {@link selectEligibleDueSources}, which applies
 * SQL eligibility (active + due + supported source type/host rules) before
 * LIMIT. The limit is runtime-aware (Cloudflare: 2, Node: 100).
 *
 * Sources are processed sequentially. One failing source does not stop the
 * remaining sources.
 *
 * @returns Deterministic summary of the source ingestion run
 */
export async function runSourcesIngestion(): Promise<SourcesIngestionResult> {
  const result: SourcesIngestionResult = {
    checked: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    ...zeroAggregates(),
  };

  const now = new Date();
  const limit = getSelectionLimit(detectRuntimeName());
  const candidates = await selectEligibleDueSources({ limit, now });

  for (const source of candidates) {
    let isDue = false;
    try {
      // Both checks use the same captured timestamp that was bound into the
      // SQL due predicate, so app/db clock differences cannot make them disagree.
      isDue = isSourceDueAt(source, now);
      // Preserve the existing health-read behavior as a safety check.
      if (isDue) {
        const dueFromHealth = await isSourceDueForCheck(source.id, now);
        if (dueFromHealth === false) {
          isDue = false;
        }
      }
    } catch {
      result.failed += 1;
      continue;
    }

    if (!isDue) {
      continue;
    }

    if (!source.baseUrl) {
      result.skipped += 1;
      continue;
    }

    result.checked += 1;

    const run = await runSourceIngestion(source.id);
    result.jobsReceived += run.total;
    result.jobsCreated += run.created;
    result.jobsUpdated += run.updated;
    result.duplicates += run.duplicate;
    result.failedRecords += run.failed;
    if (run.deactivated) result.autoDeactivatedSources += 1;

    if (run.status === "SUCCEEDED") {
      result.succeeded += 1;
    } else if (run.status === "FAILED") {
      result.failed += 1;
    } else {
      result.skipped += 1;
    }
  }

  logInfo("ingestion_run_completed", {
    checked: result.checked,
    succeeded: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    jobsReceived: result.jobsReceived,
    jobsCreated: result.jobsCreated,
    jobsUpdated: result.jobsUpdated,
    duplicates: result.duplicates,
    failedRecords: result.failedRecords,
    autoDeactivatedSources: result.autoDeactivatedSources,
  });

  return result;
}