import { eq } from "drizzle-orm";
import { ssrfFetch } from "@/lib/ssrf";
import { getDb } from "@/db/runtime";
import { sources } from "@/db/schema/sources";
import type { RawJobInput } from "@/lib/ingestion/types";
import type { FetchResult, SourceAdapter } from "../adapter";
import { errorMessage } from "./feedSource";
import {
  UNFPA_CAREERS_URL,
  UNFPA_DETAIL_ENDPOINT,
  UNFPA_LISTING_ENDPOINT,
  UNFPA_SITE_NUMBER,
  isAllowedUnfpaHost,
  isAllowedUnfpaRequestHost,
} from "../providers/unfpa";

const MAX_LISTING_LIMIT = 10;
const MAX_PAGES = 3;
const MAX_DETAIL_FETCHES = 25;
const MAX_ITEMS = 25;
const MAX_BYTES = 2 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asIsoDate(value: unknown): string | null {
  const text = asText(value);
  if (!text) return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function stripDangerousHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ");
}

export function htmlToPlainText(value: unknown): string | null {
  const html = asText(value);
  if (!html) return null;
  const cleaned = stripDangerousHtml(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|ul|ol|h1|h2|h3|h4|h5|h6|tr|table|section|article)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return cleaned || null;
}

export function buildUnfpaJobUrl(id: string): string {
  // Verified from official Oracle CE app route: /job/{jobId} (main-minimal.js)
  // and confirmed GET 200 on official host for a returned vacancy Id.
  return `${UNFPA_CAREERS_URL}/job/${encodeURIComponent(id)}`;
}

function isApprovedHttpsUrl(url: string, hostAllowed: (host: string) => boolean): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && hostAllowed(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function fetchJson(url: string): Promise<
  | { ok: true; data: unknown }
  | { ok: false; error: string }
> {
  if (!isApprovedHttpsUrl(url, isAllowedUnfpaRequestHost)) {
    return { ok: false, error: "UNFPA request host is not approved" };
  }

  let response;
  try {
    response = await ssrfFetch(url, {
      method: "GET",
      maxBytes: MAX_BYTES,
      httpsOnly: true,
      isAllowedHostname: isAllowedUnfpaRequestHost,
    });
  } catch (err: unknown) {
    return { ok: false, error: errorMessage(err) };
  }

  if (!response.ok) {
    return { ok: false, error: `HTTP ${response.status}` };
  }

  try {
    return { ok: true, data: JSON.parse(response.text ?? "") as unknown };
  } catch {
    return { ok: false, error: "Invalid JSON response" };
  }
}

export interface UnfpaListingRecord {
  id: string;
  title: string;
  postedDate: string | null;
  postingEndDate: string | null;
  primaryLocation: string | null;
}

export interface UnfpaListingPage {
  records: UnfpaListingRecord[];
  totalJobsCount: number | null;
}

export function parseUnfpaListingPage(data: unknown): UnfpaListingPage | null {
  if (!isRecord(data)) return null;
  const items = data.items;
  if (!Array.isArray(items) || items.length === 0 || !isRecord(items[0])) {
    return null;
  }
  const envelope = items[0];
  const list = envelope.requisitionList;
  const totalRaw = envelope.TotalJobsCount;
  const totalJobsCount =
    typeof totalRaw === "number" && Number.isFinite(totalRaw) ? totalRaw : null;

  if (!Array.isArray(list)) return null;
  const records: UnfpaListingRecord[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = asText(item.Id);
    const title = asText(item.Title);
    if (!id || !title) continue;
    records.push({
      id,
      title,
      postedDate: asIsoDate(item.PostedDate),
      postingEndDate: asIsoDate(item.PostingEndDate),
      primaryLocation: asText(item.PrimaryLocation),
    });
  }
  return { records, totalJobsCount };
}

export interface UnfpaDetailRecord {
  id: string;
  requisitionId: string | null;
  title: string | null;
  primaryLocation: string | null;
  externalPostedStartDate: string | null;
  externalPostedEndDate: string | null;
  postingEndDate: string | null;
  description: string | null;
  responsibilities: string | null;
  qualifications: string | null;
  shortDescription: string | null;
}

export function parseUnfpaDetail(data: unknown): UnfpaDetailRecord | null {
  if (!isRecord(data) || !Array.isArray(data.items) || data.items.length === 0) {
    return null;
  }
  const item = data.items[0];
  if (!isRecord(item)) return null;
  const id = asText(item.Id);
  if (!id) return null;

  return {
    id,
    requisitionId: asText(item.RequisitionId),
    title: asText(item.Title),
    primaryLocation: asText(item.PrimaryLocation),
    externalPostedStartDate: asIsoDate(item.ExternalPostedStartDate),
    externalPostedEndDate: asIsoDate(item.ExternalPostedEndDate),
    postingEndDate: asIsoDate(item.PostingEndDate),
    description: htmlToPlainText(item.ExternalDescriptionStr),
    responsibilities: htmlToPlainText(item.ExternalResponsibilitiesStr),
    qualifications: htmlToPlainText(item.ExternalQualificationsStr),
    shortDescription: htmlToPlainText(item.ShortDescriptionStr),
  };
}

export function buildListingUrl(offset: number, limit: number): string {
  const finder = `findReqs;siteNumber=${UNFPA_SITE_NUMBER},limit=${limit},offset=${offset},sortBy=POSTING_DATES_DESC`;
  const params = new URLSearchParams({
    onlyData: "true",
    expand: "requisitionList.secondaryLocations",
    finder,
  });
  return `${UNFPA_LISTING_ENDPOINT}?${params.toString()}`;
}

export function buildDetailUrl(id: string): string {
  const finder = `ById;Id="${id}",siteNumber=${UNFPA_SITE_NUMBER}`;
  const params = new URLSearchParams({ onlyData: "true", finder });
  return `${UNFPA_DETAIL_ENDPOINT}?${params.toString()}`;
}

function pickDeadline(
  detail: UnfpaDetailRecord | null,
  listing: UnfpaListingRecord,
): string | null {
  // Primary: ExternalPostedEndDate (detail). Fallback: listing PostingEndDate.
  // Never infer missing/null as open.
  return (
    detail?.externalPostedEndDate ??
    listing.postingEndDate ??
    detail?.postingEndDate ??
    null
  );
}

function pickPostedAt(
  detail: UnfpaDetailRecord | null,
  listing: UnfpaListingRecord,
): string | null {
  return detail?.externalPostedStartDate ?? listing.postedDate ?? null;
}

export function toRawJob(
  listing: UnfpaListingRecord,
  detail: UnfpaDetailRecord | null,
  sourceId: string,
): RawJobInput | null {
  const description = detail?.description ?? detail?.shortDescription ?? null;
  // Do not fabricate incomplete jobs when full description is unavailable.
  if (!description) return null;

  const id = detail?.id ?? listing.id;
  const url = buildUnfpaJobUrl(id);
  const requisitionId = detail?.requisitionId;

  return {
    title: detail?.title ?? listing.title,
    description,
    organizationName: "UNFPA",
    locationName: detail?.primaryLocation ?? listing.primaryLocation,
    postedAt: pickPostedAt(detail, listing),
    deadline: pickDeadline(detail, listing),
    responsibilities: detail?.responsibilities ?? null,
    requirements: detail?.qualifications ?? null,
    applicationUrl: url,
    sourceId,
    externalId: requisitionId ? `unfpa:${id}:req:${requisitionId}` : `unfpa:${id}`,
    sourceUrl: url,
  };
}

export class UnfpaJobsAdapter implements SourceAdapter {
  async fetchJobs(sourceId: string): Promise<FetchResult> {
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
    if (!isAllowedUnfpaHost(host)) {
      return { success: false, error: "Source host is not an approved UNFPA host" };
    }

    const jobs: RawJobInput[] = [];
    let offset = 0;
    let totalJobsCount: number | null = null;
    let detailFetches = 0;
    let listingRecordsSeen = 0;
    let detailFailures = 0;

    for (let page = 0; page < MAX_PAGES && jobs.length < MAX_ITEMS; page++) {
      const listingResult = await fetchJson(buildListingUrl(offset, MAX_LISTING_LIMIT));
      if (!listingResult.ok) {
        if (page === 0) {
          return { success: false, error: listingResult.error };
        }
        // A. Valid partial extraction already exists.
        if (jobs.length > 0) {
          return { success: true, jobs };
        }
        // B. No vacancy records encountered at all (defensive).
        if (listingRecordsSeen === 0) {
          return { success: true, jobs: [] };
        }
        // C. Records were seen but none usable; do not report empty success.
        return {
          success: false,
          error: `UNFPA listing page failed before any usable vacancy was extracted: ${listingResult.error}`,
        };
      }

      const parsed = parseUnfpaListingPage(listingResult.data);
      if (!parsed) {
        if (page === 0) {
          return { success: false, error: "Invalid UNFPA listing response shape" };
        }
        // A. Valid partial extraction already exists.
        if (jobs.length > 0) {
          return { success: true, jobs };
        }
        // B. No vacancy records encountered at all (defensive).
        if (listingRecordsSeen === 0) {
          return { success: true, jobs: [] };
        }
        // C. Records were seen but none usable; do not report empty success.
        return {
          success: false,
          error:
            "UNFPA listing page failed before any usable vacancy was extracted: Invalid UNFPA listing response shape",
        };
      }

      totalJobsCount = parsed.totalJobsCount ?? totalJobsCount;
      const records = parsed.records;
      if (records.length === 0) break;

      for (const listing of records) {
        if (jobs.length >= MAX_ITEMS || detailFetches >= MAX_DETAIL_FETCHES) break;
        listingRecordsSeen += 1;

        detailFetches += 1;
        const detailResult = await fetchJson(buildDetailUrl(listing.id));
        const detail = detailResult.ok ? parseUnfpaDetail(detailResult.data) : null;

        // Reject mismatched detail identity: never associate another vacancy's
        // detail payload with this listing.
        if (detail && detail.id !== listing.id) {
          detailFailures += 1;
          continue;
        }

        if (!detail) {
          // Detail request failed or response was malformed.
          detailFailures += 1;
          continue;
        }

        // Individual detail missing description: skip without fabricating.
        const job = toRawJob(listing, detail, sourceId);
        if (job) {
          jobs.push(job);
        } else {
          detailFailures += 1;
        }
      }

      offset += records.length;
      if (totalJobsCount !== null && offset >= totalJobsCount) break;
      if (records.length < MAX_LISTING_LIMIT) break;
    }

    // Valid empty listing: no vacancy records were returned by listing API.
    if (listingRecordsSeen === 0) {
      return { success: true, jobs: [] };
    }

    // If listing returned vacancies but nothing usable could be extracted, fail
    // explicitly (do not report misleading empty success).
    if (jobs.length === 0 && detailFailures > 0) {
      return {
        success: false,
        error: `UNFPA detail extraction failed for all ${detailFailures} listing record(s)`,
      };
    }

    return { success: true, jobs };
  }
}
