import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ssrfFetch } from "@/lib/ssrf";
import { getDb } from "@/db/runtime";
import { sources } from "@/db/schema/sources";
import type { RawJobInput } from "@/lib/ingestion/types";
import type { FetchResult, SourceAdapter } from "../adapter";
import { errorMessage, resolveSafeHttpUrl } from "./feedSource";
import { parseSchemaOrgJobPostingBody } from "./schemaOrgJobPosting";
import {
  UNICEF_CRAWL_DELAY_SECONDS,
  UNICEF_SITEMAP_URL,
  isAllowedUnicefHost,
  isAllowedUnicefRequestHost,
} from "../providers/unicef";
import {
  evaluateRobots,
  getMaxRobotsBytes,
  parseRobotsTxt,
  robotsStatusDecision,
  type ParsedRobots,
} from "./unicefRobots";

const MAX_SITEMAP_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_FETCHES_PER_RUN = 10;
const MAX_FAILURE_ENTRIES = 200;
const LEASE_MS = 10 * 60 * 1000;
const UNICEF_USER_AGENT = "JobEthiopiaBot/1.0 (+https://jobethiopia.et)";
const UNICEF_ROBOTS_URL = "https://jobs.unicef.org/robots.txt";

type JsonRecord = Record<string, unknown>;

export type UnicefCursorV1 = {
  v: 1;
  type: "unicef_sitemap";
  order: "url_asc";
  cycle: number;
  nextAfterUrl: string | null;
  lease: { owner: string; expiresAt: string } | null;
  failures: Record<
    string,
    { attempts: number; lastCycle: number; lastAt: string; reason: string }
  >;
  updatedAt: string;
};

export interface UnicefSitemapEntry {
  url: string;
  lastmod: string | null;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowIso(now: Date): string {
  return now.toISOString();
}

export function defaultUnicefCursor(now: Date): UnicefCursorV1 {
  return {
    v: 1,
    type: "unicef_sitemap",
    order: "url_asc",
    cycle: 0,
    nextAfterUrl: null,
    lease: null,
    failures: {},
    updatedAt: nowIso(now),
  };
}

export function parseUnicefCursor(value: unknown, now: Date): UnicefCursorV1 {
  if (!isRecord(value)) return defaultUnicefCursor(now);
  if (value.v !== 1 || value.type !== "unicef_sitemap") {
    return defaultUnicefCursor(now);
  }

  const failuresRaw = isRecord(value.failures) ? value.failures : {};
  const failures: UnicefCursorV1["failures"] = {};
  for (const [url, entry] of Object.entries(failuresRaw)) {
    if (!isRecord(entry)) continue;
    const attempts = typeof entry.attempts === "number" && Number.isFinite(entry.attempts)
      ? Math.max(1, Math.floor(entry.attempts))
      : 1;
    const lastCycle = typeof entry.lastCycle === "number" && Number.isFinite(entry.lastCycle)
      ? Math.max(0, Math.floor(entry.lastCycle))
      : 0;
    const lastAt = typeof entry.lastAt === "string" ? entry.lastAt : nowIso(now);
    const reason = typeof entry.reason === "string" ? entry.reason.slice(0, 500) : "error";
    failures[url] = { attempts, lastCycle, lastAt, reason };
  }

  const lease =
    isRecord(value.lease) &&
    typeof value.lease.owner === "string" &&
    typeof value.lease.expiresAt === "string"
      ? { owner: value.lease.owner, expiresAt: value.lease.expiresAt }
      : null;

  return {
    v: 1,
    type: "unicef_sitemap",
    order: "url_asc",
    cycle: typeof value.cycle === "number" && Number.isFinite(value.cycle)
      ? Math.max(0, Math.floor(value.cycle))
      : 0,
    nextAfterUrl:
      typeof value.nextAfterUrl === "string" && value.nextAfterUrl.trim()
        ? value.nextAfterUrl
        : null,
    lease,
    failures,
    updatedAt:
      typeof value.updatedAt === "string" ? value.updatedAt : nowIso(now),
  };
}

export function isLeaseActive(cursor: UnicefCursorV1, now: Date): boolean {
  if (!cursor.lease) return false;
  const expires = new Date(cursor.lease.expiresAt).getTime();
  if (Number.isNaN(expires)) return false;
  return expires > now.getTime();
}

export function withLease(
  cursor: UnicefCursorV1,
  owner: string,
  now: Date,
  leaseMs: number = LEASE_MS,
): UnicefCursorV1 {
  return {
    ...cursor,
    lease: {
      owner,
      expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    },
    updatedAt: nowIso(now),
  };
}

export function releaseLease(cursor: UnicefCursorV1, now: Date): UnicefCursorV1 {
  return { ...cursor, lease: null, updatedAt: nowIso(now) };
}

export function canonicalizeUnicefJobUrl(value: unknown): string | null {
  const url = resolveSafeHttpUrl(value, UNICEF_SITEMAP_URL);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (!isAllowedUnicefRequestHost(parsed.hostname)) return null;
    // Only vacancy detail pages.
    if (!parsed.pathname.startsWith("/jobs/")) return null;
    // Exclude search/listing-style pages and disallowed query surfaces.
    if (parsed.pathname === "/jobs/search") return null;
    if (parsed.search) return null;
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseUnicefSitemap(xml: string): UnicefSitemapEntry[] {
  const entries: UnicefSitemapEntry[] = [];
  const seen = new Set<string>();
  const blockRe = /<url\b[\s\S]*?<\/url>/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(xml)) !== null) {
    const chunk = block[0];
    const locMatch = chunk.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i);
    if (!locMatch) continue;
    const loc = locMatch[1]?.trim();
    const url = canonicalizeUnicefJobUrl(loc);
    if (!url || seen.has(url)) continue;
    const lastmodMatch = chunk.match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i);
    const lastmodRaw = lastmodMatch?.[1]?.trim() ?? null;
    const lastmodDate = lastmodRaw ? new Date(lastmodRaw) : null;
    const lastmod =
      lastmodDate && !Number.isNaN(lastmodDate.getTime())
        ? lastmodDate.toISOString()
        : null;
    seen.add(url);
    entries.push({ url, lastmod });
  }
  return entries.sort((a, b) => a.url.localeCompare(b.url));
}

export function selectUnicefBatch(
  entries: UnicefSitemapEntry[],
  cursor: Pick<UnicefCursorV1, "nextAfterUrl">,
  limit: number,
): { batch: UnicefSitemapEntry[]; wrapped: boolean } {
  if (entries.length === 0 || limit <= 0) return { batch: [], wrapped: false };
  const sorted = [...entries].sort((a, b) => a.url.localeCompare(b.url));
  const startIndex = (() => {
    if (!cursor.nextAfterUrl) return 0;
    const idx = sorted.findIndex((e) => e.url === cursor.nextAfterUrl);
    if (idx === -1) {
      // URL removed/reordered: resume at insertion point (first URL > nextAfterUrl).
      const insertAt = sorted.findIndex((e) => e.url > cursor.nextAfterUrl!);
      return insertAt === -1 ? 0 : insertAt;
    }
    return idx + 1;
  })();

  if (startIndex >= sorted.length) {
    // Past end: wrap.
    return { batch: sorted.slice(0, limit), wrapped: true };
  }

  const tail = sorted.slice(startIndex, startIndex + limit);
  if (tail.length >= limit) return { batch: tail, wrapped: false };

  // Wrap around to cover full cycle without starving early entries.
  const remaining = limit - tail.length;
  const head = sorted.slice(0, Math.min(remaining, startIndex));
  return { batch: [...tail, ...head], wrapped: head.length > 0 || startIndex === 0 && tail.length === sorted.length };
}

export function advanceCursorAfterBatch(
  cursor: UnicefCursorV1,
  batch: UnicefSitemapEntry[],
  wrapped: boolean,
  now: Date,
  failedUrls: Map<string, string>,
): UnicefCursorV1 {
  const next: UnicefCursorV1 = {
    ...cursor,
    lease: null,
    updatedAt: nowIso(now),
    failures: { ...cursor.failures },
  };

  for (const [url, reason] of failedUrls.entries()) {
    const prev = next.failures[url];
    next.failures[url] = {
      attempts: (prev?.attempts ?? 0) + 1,
      lastCycle: next.cycle,
      lastAt: nowIso(now),
      reason: reason.slice(0, 500),
    };
  }

  // Bound failures map.
  const failureEntries = Object.entries(next.failures);
  if (failureEntries.length > MAX_FAILURE_ENTRIES) {
    failureEntries.sort((a, b) => (a[1].lastAt < b[1].lastAt ? -1 : 1));
    next.failures = Object.fromEntries(
      failureEntries.slice(failureEntries.length - MAX_FAILURE_ENTRIES),
    );
  }

  if (batch.length > 0) {
    next.nextAfterUrl = batch[batch.length - 1]!.url;
  }
  if (wrapped) {
    next.cycle = cursor.cycle + 1;
    // On wrap we keep nextAfterUrl at last processed (from wrapped head) so
    // next run continues after it; cycle increment marks a new cycle.
  }

  return next;
}

function pruneStaleFailures(
  cursor: UnicefCursorV1,
  currentUrls: Set<string>,
): UnicefCursorV1 {
  let changed = false;
  const failures: UnicefCursorV1["failures"] = {};
  for (const [url, entry] of Object.entries(cursor.failures)) {
    if (currentUrls.has(url)) {
      failures[url] = entry;
    } else {
      changed = true;
    }
  }
  return changed ? { ...cursor, failures } : cursor;
}

async function fetchText(url: string, maxBytes: number): Promise<
  | { ok: true; status: number; text: string }
  | { ok: false; status: number | null; error: string }
> {
  if (!isApprovedHttpsUrl(url, isAllowedUnicefRequestHost)) {
    return { ok: false, status: null, error: "UNICEF request host is not approved" };
  }
  let response;
  try {
    response = await ssrfFetch(url, {
      method: "GET",
      maxBytes,
      headers: { "user-agent": UNICEF_USER_AGENT, accept: "text/plain,text/xml,text/html,application/xhtml+xml,*/*;q=0.8" },
      httpsOnly: true,
      isAllowedHostname: isAllowedUnicefRequestHost,
    });
  } catch (err: unknown) {
    return { ok: false, status: null, error: errorMessage(err) };
  }

  // Only an explicit HTTP 200 is acceptable for sitemap/detail parsing.
  // Reject 202/204/206 and any unexpected redirect/final 3xx response.
  if (response.status !== 200) {
    return {
      ok: false,
      status: response.status,
      error: `HTTP ${response.status}`,
    };
  }

  return { ok: true, status: response.status, text: response.text ?? "" };
}

type RobotsPolicy =
  | { ok: true; robots: ParsedRobots; crawlDelaySeconds: number | null }
  | { ok: false; error: string };

async function loadUnicefRobotsPolicy(): Promise<RobotsPolicy> {
  let response;
  try {
    response = await ssrfFetch(UNICEF_ROBOTS_URL, {
      method: "GET",
      maxBytes: getMaxRobotsBytes(),
      headers: { "user-agent": UNICEF_USER_AGENT, accept: "text/plain,*/*;q=0.8" },
      httpsOnly: true,
      isAllowedHostname: isAllowedUnicefRequestHost,
    });
  } catch (err: unknown) {
    // Fail closed on network/timeout/DNS/SSRF errors.
    return { ok: false, error: `robots_fetch_failed:${errorMessage(err)}` };
  }

  const decision = robotsStatusDecision(response.status);
  if (decision === "deny") {
    return { ok: false, error: `robots_unavailable_http_${response.status}` };
  }
  if (decision === "allow") {
    return { ok: true, robots: { groups: [] }, crawlDelaySeconds: null };
  }

  // parse (2xx)
  if (response.status !== 200) {
    // Unexpected 2xx (e.g. 202/204/206) - fail closed for safety.
    return { ok: false, error: `robots_unexpected_http_${response.status}` };
  }

  const robots = parseRobotsTxt(response.text ?? "");
  const probe = evaluateRobots(robots, "JobEthiopiaBot", UNICEF_SITEMAP_URL);
  return { ok: true, robots, crawlDelaySeconds: probe.crawlDelaySeconds };
}

function isUrlAllowedByRobots(robots: ParsedRobots, url: string): { allowed: boolean; reason: string } {
  const decision = evaluateRobots(robots, "JobEthiopiaBot", url);
  return { allowed: decision.allowed, reason: decision.reason };
}

function isApprovedHttpsUrl(url: string, hostAllowed: (host: string) => boolean): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && hostAllowed(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function canonicalizeDetailIdentityUrl(detailUrl: string): string {
  try {
    const url = new URL(detailUrl);
    url.hash = "";
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }
    url.hostname = url.hostname.toLowerCase();
    return url.toString();
  } catch {
    return detailUrl;
  }
}

function isGenericExternalId(value: string | null | undefined, sourceName: string): boolean {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  const generic = new Set([
    sourceName.trim().toLowerCase(),
    "unicef careers",
    "unicef",
    "requisition id",
    "job posting",
  ]);
  if (generic.has(normalized)) return true;
  // A URL is not a stable requisition/value identifier; use our deterministic fallback.
  if (/^https?:\/\//i.test(normalized)) return true;
  return false;
}

function stableUnicefExternalId(detailUrl: string): string {
  return `unicef:detail:${canonicalizeDetailIdentityUrl(detailUrl)}`;
}

function mapJsonLdJob(job: RawJobInput, detailUrl: string, sourceName: string): RawJobInput {
  const canonicalDetailUrl = canonicalizeDetailIdentityUrl(detailUrl);
  const candidateApplicationUrl =
    job.applicationUrl && isApprovedHttpsUrl(job.applicationUrl, isAllowedUnicefRequestHost)
      ? canonicalizeDetailIdentityUrl(job.applicationUrl)
      : null;
  // Only keep a distinct application URL when it is provably the same vacancy.
  // Otherwise prefer the canonical fetched detail URL (safe, no cross-vacancy link).
  const applicationUrl =
    candidateApplicationUrl && candidateApplicationUrl === canonicalDetailUrl
      ? candidateApplicationUrl
      : canonicalDetailUrl;

  const externalId = !isGenericExternalId(job.externalId, sourceName)
    ? job.externalId!.trim()
    : stableUnicefExternalId(canonicalDetailUrl);

  return {
    ...job,
    // Canonical source identity is the fetched detail page URL.
    sourceUrl: canonicalDetailUrl,
    // Keep application URL only when proven same-vacancy; never cross-vacancy.
    applicationUrl,
    externalId,
    // Missing/malformed validThrough has already been mapped to null by parser.
  };
}

export async function claimUnicefCursor(
  sourceId: string,
  now: Date,
  owner: string = randomUUID(),
): Promise<{ claimed: boolean; cursor: UnicefCursorV1; owner: string } | null> {
  const db = await getDb();
  const row = await db.query.sources.findFirst({
    where: eq(sources.id, sourceId),
    columns: { id: true, ingestionCursor: true },
  });
  if (!row) return null;

  const current = parseUnicefCursor(row.ingestionCursor, now);
  if (isLeaseActive(current, now)) {
    return { claimed: false, cursor: current, owner };
  }

  const claimedCursor = withLease(current, owner, now);
  const updated = await db
    .update(sources)
    .set({
      ingestionCursor: claimedCursor as unknown as Record<string, unknown>,
    })
    .where(
      and(
        eq(sources.id, sourceId),
        sql`(
          ${sources.ingestionCursor} is null
          or (${sources.ingestionCursor}->'lease') is null
          or (${sources.ingestionCursor}->'lease' = 'null'::jsonb)
          or (${sources.ingestionCursor}->'lease'->>'expiresAt') is null
          or ((${sources.ingestionCursor}->'lease'->>'expiresAt')::timestamptz <= ${now.toISOString()}::timestamptz)
        )`,
      ),
    )
    .returning({ ingestionCursor: sources.ingestionCursor });

  if (updated.length === 0) {
    const fresh = await db.query.sources.findFirst({
      where: eq(sources.id, sourceId),
      columns: { ingestionCursor: true },
    });
    return {
      claimed: false,
      cursor: parseUnicefCursor(fresh?.ingestionCursor, now),
      owner,
    };
  }

  return { claimed: true, cursor: claimedCursor, owner };
}

export async function saveUnicefCursor(
  sourceId: string,
  owner: string,
  cursor: UnicefCursorV1,
): Promise<boolean> {
  const db = await getDb();
  const updated = await db
    .update(sources)
    .set({ ingestionCursor: cursor as unknown as Record<string, unknown> })
    .where(
      and(
        eq(sources.id, sourceId),
        sql`${sources.ingestionCursor}->'lease'->>'owner' = ${owner}`,
      ),
    )
    .returning({ id: sources.id });
  return updated.length > 0;
}

export function shouldRetryFailedUrl(
  failure: { attempts: number; lastCycle: number; lastAt: string; reason: string } | undefined,
  currentCycle: number,
): boolean {
  if (!failure) return true;
  // Reconsider in a later cycle; skip repeated failure in same cycle.
  return failure.lastCycle < currentCycle;
}

export class UnicefJobsAdapter implements SourceAdapter {
  constructor(
    private readonly options?: {
      maxDetailsPerRun?: number;
      crawlDelayMs?: number;
      now?: () => Date;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  async fetchJobs(sourceId: string): Promise<FetchResult> {
    const nowFn = this.options?.now ?? (() => new Date());
    const sleep =
      this.options?.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const maxDetails = this.options?.maxDetailsPerRun ?? MAX_DETAIL_FETCHES_PER_RUN;
    const minCrawlDelayMs = Math.max(
      UNICEF_CRAWL_DELAY_SECONDS * 1000,
      this.options?.crawlDelayMs ?? 0,
    );

    const db = await getDb();
    const source = await db.query.sources.findFirst({
      where: eq(sources.id, sourceId),
      columns: { id: true, baseUrl: true, name: true },
    });

    if (!source) return { success: false, error: "Source not found" };
    if (!source.baseUrl) {
      return { success: false, error: "Source has no base URL configured" };
    }

    let host: string;
    try {
      host = new URL(source.baseUrl).hostname.toLowerCase();
    } catch {
      return { success: false, error: "Source has an invalid base URL" };
    }
    if (!isAllowedUnicefHost(host)) {
      return { success: false, error: "Source host is not an approved UNICEF host" };
    }

    const now = nowFn();
    const claim = await claimUnicefCursor(sourceId, now);
    if (!claim) return { success: false, error: "Source not found" };
    if (!claim.claimed) {
      // Another worker/run owns an active lease.
      return { success: true, jobs: [] };
    }

    const owner = claim.owner;
    let cursor = claim.cursor;

    try {
      const robotsPolicy = await loadUnicefRobotsPolicy();
      if (!robotsPolicy.ok) {
        cursor = releaseLease(cursor, nowFn());
        await saveUnicefCursor(sourceId, owner, cursor);
        return { success: false, error: `UNICEF robots.txt blocked crawl: ${robotsPolicy.error}` };
      }

      const crawlDelayMs = Math.max(
        minCrawlDelayMs,
        (robotsPolicy.crawlDelaySeconds ?? 0) * 1000,
      );

      const sitemapAllowed = isUrlAllowedByRobots(robotsPolicy.robots, UNICEF_SITEMAP_URL);
      if (!sitemapAllowed.allowed) {
        cursor = releaseLease(cursor, nowFn());
        await saveUnicefCursor(sourceId, owner, cursor);
        return {
          success: false,
          error: `UNICEF sitemap disallowed by robots.txt (${sitemapAllowed.reason})`,
        };
      }

      const sitemapResult = await fetchText(UNICEF_SITEMAP_URL, MAX_SITEMAP_BYTES);
      if (!sitemapResult.ok) {
        const failed = new Map<string, string>([["__sitemap__", sitemapResult.error]]);
        cursor = advanceCursorAfterBatch(cursor, [], false, nowFn(), failed);
        await saveUnicefCursor(sourceId, owner, cursor);
        return { success: false, error: `Sitemap fetch failed: ${sitemapResult.error}` };
      }

      const entries = parseUnicefSitemap(sitemapResult.text);
      if (entries.length === 0) {
        cursor = releaseLease(cursor, nowFn());
        await saveUnicefCursor(sourceId, owner, cursor);
        return { success: false, error: "UNICEF sitemap contained no usable job URLs" };
      }

      cursor = pruneStaleFailures(cursor, new Set(entries.map((e) => e.url)));

      const { batch, wrapped } = selectUnicefBatch(entries, cursor, maxDetails);
      const jobs: RawJobInput[] = [];
      const failedUrls = new Map<string, string>();

      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i]!;
        if (i > 0) {
          await sleep(crawlDelayMs);
        }

        // Skip retrying a URL that failed in the same cycle; advance past it.
        const failure = cursor.failures[entry.url];
        if (!shouldRetryFailedUrl(failure, cursor.cycle)) {
          failedUrls.set(entry.url, failure?.reason ?? "previous_failure_same_cycle");
          continue;
        }

        const detailAllowed = isUrlAllowedByRobots(robotsPolicy.robots, entry.url);
        if (!detailAllowed.allowed) {
          failedUrls.set(entry.url, `disallowed_by_robots:${detailAllowed.reason}`);
          continue;
        }

        const detail = await fetchText(entry.url, MAX_DETAIL_BYTES);
        if (!detail.ok) {
          failedUrls.set(entry.url, detail.error);
          continue;
        }

        // Conservative: empty/near-empty or 202-like non-job body (202 already non-ok above) => skip.
        const body = detail.text.trim();
        if (!body) {
          failedUrls.set(entry.url, "empty_body");
          continue;
        }

        const parsed = parseSchemaOrgJobPostingBody(
          body,
          {
            sourceId: source.id,
            sourceName: source.name,
            baseUrl: entry.url,
          },
          { maxItems: 10, canonicalPageUrl: entry.url },
        );

        if (!parsed.ok) {
          failedUrls.set(entry.url, parsed.error);
          continue;
        }
        if (parsed.jobs.length === 0) {
          failedUrls.set(entry.url, "no_jobposting_jsonld");
          continue;
        }
        if (parsed.jobs.length > 1) {
          failedUrls.set(entry.url, "ambiguous_multiple_jobpostings");
          continue;
        }

        for (const job of parsed.jobs) {
          // Bind source identity to the fetched detail page; reject/avoid cross-vacancy URLs.
          jobs.push(mapJsonLdJob(job, entry.url, source.name));
        }
      }

      const finalCursor = advanceCursorAfterBatch(cursor, batch, wrapped, nowFn(), failedUrls);
      await saveUnicefCursor(sourceId, owner, finalCursor);

      return { success: true, jobs };
    } catch (err: unknown) {
      // Release lease on unexpected error so it doesn't block until expiry.
      try {
        const released = releaseLease(parseUnicefCursor(cursor, nowFn()), nowFn());
        await saveUnicefCursor(sourceId, owner, released);
      } catch {
        // lease will expire
      }
      return { success: false, error: errorMessage(err) };
    }
  }
}
