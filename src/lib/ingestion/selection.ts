import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { getDb } from "@/db/runtime";
import { sources } from "@/db/schema/sources";
import {
  getAutomatedAirlineProviders,
  isAllowedAirlineHost,
} from "@/lib/sources/providers/registry";
import {
  getAutomatedUnfpaWebsiteUrls,
  isAllowedUnfpaHost,
} from "@/lib/sources/providers/unfpa";
import {
  getAutomatedUnicefWebsiteUrls,
  isAllowedUnicefHost,
} from "@/lib/sources/providers/unicef";
import { isFacebookIngestionEnabled } from "@/lib/facebook/config";
import { getAdapterForSourceRecord } from "@/lib/sources/adapters";

export type SelectionSourceType = (typeof sources.$inferSelect)["sourceType"];

export interface SelectionCandidate {
  id: string;
  name: string;
  sourceType: SelectionSourceType;
  baseUrl: string | null;
  lastSuccessfulCheck: Date | null;
  checkFrequencyMinutes: number | null;
}

export const DEFAULT_CLOUDFLARE_SELECTION_LIMIT = 2;
export const DEFAULT_NODE_SELECTION_LIMIT = 100;

const STRUCTURED_SOURCE_TYPES: readonly SelectionSourceType[] = [
  "API",
  "FEED",
];

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const CANONICAL_IPV4_OCTET =
  "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const CANONICAL_IPV4 =
  `(?:(?:${CANONICAL_IPV4_OCTET})\\.){3}(?:${CANONICAL_IPV4_OCTET})`;
/** Canonical dotted-decimal IPv4 only (no leading zeros, 4 octets, 0-255). */
export const CANONICAL_IPV4_ONLY_SQL_PATTERN = `^${CANONICAL_IPV4}$`;
// DNS hostname whose final label is not a numeric IPv4 form. This prevents
// malformed numeric-ending hosts (e.g. 999.999.999.999, example.123) and
// hexadecimal numeric final labels (e.g. 0x, example.0x, example.0x7f) that
// WHATWG URL parsing treats as IPv4 numbers / invalid hosts, while still
// allowing valid domains (example.0xg) and canonical IPv4 (handled above).
const DNS_HOST =
  `(?:(?:${DNS_LABEL})\\.)*(?!(?:[0-9]+|0x[0-9a-f]*)(?=(?::[0-9]{1,5})?(?:[/?#]|$)))${DNS_LABEL}`;

/**
 * SQL-side URL guard for URL-dependent structured source types (API/FEED). It
 * accepts an absolute HTTP(S) URL with a syntactically valid DNS hostname or a
 * canonical IPv4 address, optional explicit numeric port (1-65535, no leading
 * zeros), no credentials in authority, and no whitespace. Complex URL parsing
 * stays in the adapters; this deliberately conservative predicate keeps
 * unusable rows from taking a selection slot before LIMIT.
 *
 * IPv6 literal hosts are intentionally unsupported by source URL policy. The
 * pattern uses DNS-label/IPv4 host syntax and the JS mirror rejects bracketed
 * hosts, so IPv6 literals are excluded consistently rather than partially matched.
 */
export const ABSOLUTE_HTTP_URL_SQL_PATTERN =
  `^https?://(?:${CANONICAL_IPV4}|${DNS_HOST})(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3}))?(?:[/?#]\\S*)?$`;
export const URL_WHITESPACE_SQL_PATTERN = "\\s";
/** Captures URL authority (host[:port]) so credential checks apply only there. */
export const AUTHORITY_SQL_PATTERN = "^https?://([^/?#]*)";
/** Host portion of authority (no port), for numeric-IP normalization guards. */
export const HOST_SQL_PATTERN = "^https?://([^/?#:]*)";
/** Any dotted sequence of decimal or 0x-prefixed hex labels (numeric IP forms, including empty-suffix 0x). */
export const NUMERIC_HEX_IP_SQL_PATTERN =
  "^(?:[0-9]+|0x[0-9a-f]*)(?:\\.(?:[0-9]+|0x[0-9a-f]*))*$";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hostPatternsFor(hosts: Iterable<string>): string[] {
  const normalized = new Set<string>();
  for (const host of hosts) normalized.add(host.toLowerCase());
  return [...normalized].map(
    (host) =>
      `^https?://(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)*${escapeRegex(host)}(?:[/?#]\\S*)?$`,
  );
}

function exactHostPatternsFor(hosts: Iterable<string>): string[] {
  const normalized = new Set<string>();
  for (const host of hosts) normalized.add(host.toLowerCase());
  return [...normalized].map(
    (host) => `^https?://${escapeRegex(host)}(?:[/?#]\\S*)?$`,
  );
}

function automatedWebsiteHostPatterns(): string[] {
  const airlineHosts = new Set<string>();
  for (const provider of getAutomatedAirlineProviders()) {
    for (const host of provider.hosts) airlineHosts.add(host.toLowerCase());
  }

  const exactHosts = new Set<string>();
  for (const url of [
    ...getAutomatedUnfpaWebsiteUrls(),
    ...getAutomatedUnicefWebsiteUrls(),
  ]) {
    try {
      exactHosts.add(new URL(url).hostname.toLowerCase());
    } catch {
      // ignore invalid config constant
    }
  }

  return [
    ...hostPatternsFor(airlineHosts),
    ...exactHostPatternsFor(exactHosts),
  ];
}

/**
 * App-side mirror of {@link ABSOLUTE_HTTP_URL_SQL_PATTERN} and its companion SQL
 * guards. This is defense in depth only: SQL applies the same exclusion before
 * LIMIT so unusable rows cannot crowd out eligible sources.
 */
function isCanonicalIPv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isSupportedDnsHostname(hostname: string): boolean {
  const labels = hostname.split(".");
  if (labels.length === 0) return false;
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
  if (labels.some((label) => label.length === 0 || !dnsLabel.test(label))) {
    return false;
  }
  const last = labels[labels.length - 1] ?? "";
  // Reject numeric-ending/all-numeric hostnames (e.g. example.123, 999.999.999.999)
  // and hexadecimal numeric final labels (e.g. 0x, 0x7f) that WHATWG URL parsing
  // treats as IPv4 numbers / invalid hosts. Preserve valid DNS labels like 0xg.
  // Canonical IPv4 is handled separately.
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/i.test(last)) return false;
  if (labels.every((label) => /^[0-9]+$/.test(label))) return false;
  return true;
}

export function isUsableAbsoluteHttpUrl(baseUrl: string | null): boolean {
  if (typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  // Reject leading/trailing/internal whitespace consistently with SQL guards.
  if (trimmed === "" || trimmed !== baseUrl || /\s/.test(baseUrl)) return false;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;

  // Reject credentials in authority only. `@` is valid in path/query/fragment.
  const schemeSeparator = trimmed.indexOf("://");
  if (schemeSeparator < 0) return false;
  const authority = trimmed.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return false;

  // IPv6 literal hosts are intentionally unsupported by source URL policy.
  // The SQL eligibility regex uses DNS-label/IPv4 host syntax and cannot safely
  // express full IPv6 validation, so bracketed hosts are excluded consistently.
  if (authority.startsWith("[") || url.hostname.startsWith("[")) return false;

  // Validate the host as written (not URL-normalized) so SQL and JS apply the
  // same canonical IPv4 / DNS rules. This rejects non-canonical forms that
  // URL parsing normalizes (e.g. leading-zero octets, short numeric IP forms).
  const hostAsWritten = authority.replace(/:([0-9]+)$/, "").toLowerCase();
  if (hostAsWritten !== url.hostname.toLowerCase()) return false;
  if (
    !isCanonicalIPv4(hostAsWritten) &&
    !isSupportedDnsHostname(hostAsWritten)
  ) {
    return false;
  }

  // Allow an explicit numeric port (1-65535, no leading zeros). Default ports
  // may be normalized away by URL parsing, so inspect the original authority.
  const portMatch = authority.match(/:([0-9]+)$/);
  if (portMatch) {
    const rawPort = portMatch[1];
    if (!/^(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3})$/.test(rawPort)) {
      return false;
    }
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  } else if (authority.includes(":")) {
    // Non-port colon (e.g. malformed host/port or IPv6 form) is unsupported.
    return false;
  }

  return true;
}

/**
 * Validates a WEBSITE source URL against the automated airline registry.
 *
 * WEBSITE policy remains stricter than structured feeds: no explicit port.
 */
export function isApprovedAutomatedAirlineWebsiteUrl(
  baseUrl: string | null,
): boolean {
  if (!isUsableAbsoluteHttpUrl(baseUrl)) return false;
  const trimmed = baseUrl!.trim();
  const schemeSeparator = trimmed.indexOf("://");
  const authority = trimmed.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
  if (authority.includes(":")) return false;
  return isAllowedAirlineHost(new URL(trimmed).hostname);
}

/**
 * Validates a WEBSITE source URL against approved automated website providers
 * (airline allow-list + exact approved UN agency hosts). Same strict URL/port
 * rules as airline websites. SQL predicates below encode the same constraints.
 */
export function isApprovedAutomatedWebsiteUrl(
  baseUrl: string | null,
): boolean {
  if (!isUsableAbsoluteHttpUrl(baseUrl)) return false;
  const trimmed = baseUrl!.trim();
  const schemeSeparator = trimmed.indexOf("://");
  const authority = trimmed.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
  if (authority.includes(":")) return false;
  const host = new URL(trimmed).hostname;
  return (
    isAllowedAirlineHost(host) ||
    isAllowedUnfpaHost(host) ||
    isAllowedUnicefHost(host)
  );
}

export function isSourceDueAt(
  source: Pick<
    SelectionCandidate,
    "lastSuccessfulCheck" | "checkFrequencyMinutes"
  >,
  now: Date,
): boolean {
  if (!source.lastSuccessfulCheck) return true;
  if (source.checkFrequencyMinutes === null) return true;
  const elapsedMs = now.getTime() - source.lastSuccessfulCheck.getTime();
  return elapsedMs >= source.checkFrequencyMinutes * 60 * 1000;
}

function duePredicate(now: Date): SQL {
  // One captured application timestamp is bound into the SQL predicate. The
  // health recheck in runSource.ts compares against this same captured value,
  // so app/DB clock skew cannot make the two due decisions disagree.
  return or(
    isNull(sources.lastSuccessfulCheck),
    isNull(sources.checkFrequencyMinutes),
    sql`${sources.lastSuccessfulCheck} <= (${now}::timestamptz - make_interval(mins => ${sources.checkFrequencyMinutes}))`,
  )!;
}

function adapterAvailable(
  sourceType: SelectionSourceType,
  baseUrl: string | null = null,
): boolean {
  return getAdapterForSourceRecord({ sourceType, baseUrl }) !== null;
}

function usableHttpUrlPredicate(): SQL {
  return and(
    sql`${sources.baseUrl} is not null`,
    sql`btrim(${sources.baseUrl}) <> ''`,
    sql`${sources.baseUrl} !~* ${URL_WHITESPACE_SQL_PATTERN}`,
    // Credentials are rejected in authority only; '@' is valid in path/query.
    // Lowercase before extraction so mixed-case schemes (HTTPS://) still match.
    sql`substring(lower(${sources.baseUrl}) from ${AUTHORITY_SQL_PATTERN}) not like '%@%'`,
    sql`${sources.baseUrl} ~* ${ABSOLUTE_HTTP_URL_SQL_PATTERN}`,
    // Reject non-canonical numeric/hex IP hosts (e.g. 0x7f000001, 127.0.0.0x1)
    // that WHATWG URL parsing would normalize to IPv4. Canonical IPv4 remains allowed.
    sql`NOT (lower(substring(lower(${sources.baseUrl}) from ${HOST_SQL_PATTERN})) ~ ${NUMERIC_HEX_IP_SQL_PATTERN} AND lower(substring(lower(${sources.baseUrl}) from ${HOST_SQL_PATTERN})) !~ ${CANONICAL_IPV4_ONLY_SQL_PATTERN})`,
  )!;
}

function websiteEligibilityPredicate(): SQL {
  const patterns = automatedWebsiteHostPatterns();
  if (patterns.length === 0) {
    return sql`false`;
  }

  const hostMatches = patterns.map(
    (pattern) => sql`${sources.baseUrl} ~* ${pattern}`,
  );

  return and(
    eq(sources.sourceType, "WEBSITE"),
    usableHttpUrlPredicate(),
    // WEBSITE policy is stricter than structured feeds: no explicit port.
    // Lowercase before extraction so mixed-case schemes (HTTPS://) still match.
    sql`substring(lower(${sources.baseUrl}) from ${AUTHORITY_SQL_PATTERN}) not like '%:%'`,
    or(...hostMatches)!,
  )!;
}

function eligibilityPredicate(now: Date): SQL {
  const typeClauses: SQL[] = [];

  const structuredTypes = STRUCTURED_SOURCE_TYPES.filter((type) =>
    adapterAvailable(type),
  );
  if (structuredTypes.length > 0) {
    typeClauses.push(
      and(
        inArray(sources.sourceType, structuredTypes),
        usableHttpUrlPredicate(),
      )!,
    );
  }

  const automatedProvider = getAutomatedAirlineProviders()[0];
  const hasAutomatedWebsiteProvider =
    (!!automatedProvider &&
      adapterAvailable("WEBSITE", automatedProvider.careersUrl)) ||
    getAutomatedUnfpaWebsiteUrls().some((url) => adapterAvailable("WEBSITE", url)) ||
    getAutomatedUnicefWebsiteUrls().some((url) => adapterAvailable("WEBSITE", url));
  if (hasAutomatedWebsiteProvider) {
    typeClauses.push(websiteEligibilityPredicate());
  }

  if (isFacebookIngestionEnabled() && adapterAvailable("FACEBOOK")) {
    // The Facebook adapter reads `facebookPageId`, not `baseUrl`, so no URL
    // predicate applies here; the flag and adapter presence remain the gates.
    typeClauses.push(eq(sources.sourceType, "FACEBOOK"));
  }

  const typePredicate =
    typeClauses.length === 0 ? sql`false` : or(...typeClauses)!;

  return and(eq(sources.isActive, true), duePredicate(now), typePredicate)!;
}

export function getSelectionLimit(runtime?: string): number {
  // Only an explicit Cloudflare signal uses the small subrequest budget.
  // NEXT_RUNTIME=edge is deliberately not treated as Cloudflare here.
  if (runtime === "cloudflare") {
    return DEFAULT_CLOUDFLARE_SELECTION_LIMIT;
  }
  return DEFAULT_NODE_SELECTION_LIMIT;
}

export interface SelectEligibleDueSourcesOptions {
  limit: number;
  now?: Date;
}

export async function selectEligibleDueSources(
  options: SelectEligibleDueSourcesOptions,
): Promise<SelectionCandidate[]> {
  const now = options.now ?? new Date();
  const db = await getDb();
  const rows = await db
    .select({
      id: sources.id,
      name: sources.name,
      sourceType: sources.sourceType,
      baseUrl: sources.baseUrl,
      lastSuccessfulCheck: sources.lastSuccessfulCheck,
      checkFrequencyMinutes: sources.checkFrequencyMinutes,
    })
    .from(sources)
    .where(eligibilityPredicate(now))
    .orderBy(asc(sources.lastSuccessfulCheck), desc(sources.consecutiveFailures))
    .limit(options.limit);

  // Defense in depth: apply the same eligibility rules to the rows returned by
  // the SQL query. SQL still enforces them before LIMIT so ineligible rows do
  // not crowd out eligible sources.
  return rows.filter((row) => {
    if (!isSourceDueAt(row, now)) return false;
    if (getAdapterForSourceRecord(row) === null) return false;
    if (row.sourceType === "API" || row.sourceType === "FEED") {
      return isUsableAbsoluteHttpUrl(row.baseUrl);
    }
    if (row.sourceType === "WEBSITE") {
      return isApprovedAutomatedWebsiteUrl(row.baseUrl);
    }
    if (row.sourceType === "FACEBOOK") {
      return isFacebookIngestionEnabled();
    }
    return false;
  });
}
