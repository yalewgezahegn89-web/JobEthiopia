import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { sources } from "@/db/schema/sources";

type AnyMock = Mock;

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  getAdapterForSourceRecord: vi.fn(),
  getDb: vi.fn(),
}));

vi.mock("@/db/runtime", () => {
  const limit = vi.fn(async () => mocks.rows);
  const orderBy = vi.fn(() => ({ limit }));
  const where = vi.fn(() => ({ orderBy }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const db = {
    select,
    __mocks: { select, from, where, orderBy, limit },
  };
  mocks.getDb.mockResolvedValue(db);
  return {
    getDb: (...args: unknown[]) => mocks.getDb(...args),
    __db: db,
  };
});

vi.mock("@/lib/sources/adapters", () => ({
  getAdapterForSourceRecord: (...args: unknown[]) =>
    mocks.getAdapterForSourceRecord(...args),
}));

import {
  ABSOLUTE_HTTP_URL_SQL_PATTERN,
  AUTHORITY_SQL_PATTERN,
  CANONICAL_IPV4_ONLY_SQL_PATTERN,
  DEFAULT_CLOUDFLARE_SELECTION_LIMIT,
  DEFAULT_NODE_SELECTION_LIMIT,
  getSelectionLimit,
  HOST_SQL_PATTERN,
  isApprovedAutomatedAirlineWebsiteUrl,
  isApprovedAutomatedWebsiteUrl,
  isSourceDueAt,
  isUsableAbsoluteHttpUrl,
  NUMERIC_HEX_IP_SQL_PATTERN,
  selectEligibleDueSources,
  URL_WHITESPACE_SQL_PATTERN,
} from "../selection";
import { getDb } from "@/db/runtime";

interface DbMockMap {
  select: AnyMock;
  from: AnyMock;
  where: AnyMock;
  orderBy: AnyMock;
  limit: AnyMock;
}

const dbMocks = (
  (await getDb()) as unknown as { __mocks: DbMockMap }
).__mocks;
const dialect = new PgDialect();

function sqlToString(node: unknown): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(node as SQL);
}

function capturedWhere(): { sqlText: string; params: unknown[] } {
  expect(dbMocks.where).toHaveBeenCalledTimes(1);
  const result = sqlToString(dbMocks.where.mock.calls[0][0]);
  return { sqlText: result.sql, params: result.params };
}

function expectWhereBeforeLimit(): void {
  expect(dbMocks.where.mock.invocationCallOrder[0]).toBeLessThan(
    dbMocks.orderBy.mock.invocationCallOrder[0],
  );
  expect(dbMocks.orderBy.mock.invocationCallOrder[0]).toBeLessThan(
    dbMocks.limit.mock.invocationCallOrder[0],
  );
}

function expectUrlEligibilityInSql(
  sqlText: string,
  params: unknown[],
): void {
  expect(sqlText).toContain('"sources"."base_url" is not null');
  expect(sqlText).toContain("btrim(\"sources\".\"base_url\") <> ''");
  expect(sqlText).toContain("!~*");
  // Credential check is scoped to authority, not the whole URL.
  expect(sqlText).toContain("substring");
  expect(sqlText).toContain("not like '%@%'");
  expect(sqlText).toContain('"sources"."base_url" ~*');
  expect(params).toContain(URL_WHITESPACE_SQL_PATTERN);
  expect(params).toContain(AUTHORITY_SQL_PATTERN);
  expect(params).toContain(ABSOLUTE_HTTP_URL_SQL_PATTERN);
  // Explicit numeric ports are allowed for structured URLs.
  expect(ABSOLUTE_HTTP_URL_SQL_PATTERN).toContain("6553");
  // Non-canonical numeric/hex IP normalization guard is present in SQL.
  expect(params).toContain(HOST_SQL_PATTERN);
  expect(params).toContain(NUMERIC_HEX_IP_SQL_PATTERN);
  expect(params).toContain(CANONICAL_IPV4_ONLY_SQL_PATTERN);
}

describe("URL usability (app-side mirror of the SQL guard)", () => {
  it.each<[string, string | null, boolean]>([
    ["API with NULL baseUrl", null, false],
    ["API with an empty URL", "", false],
    ["API with a whitespace-only URL", "   ", false],
    ["FEED with NULL baseUrl", null, false],
    ["FEED with a blank URL", "  ", false],
    ["API with a malformed URL", "not-a-url", false],
    ["FEED with a non-HTTP(S) URL", "ftp://feeds.example.com/jobs", false],
    ["API with credentials in authority", "https://user:pass@example.com/jobs", false],
    ["FEED with userinfo credential in authority", "https://token@example.com/jobs", false],
    ["API with @ credential form in authority", "https://example.com@evil.test/jobs", false],
    ["valid explicit numeric port", "https://example.com:8443/jobs", true],
    ["valid explicit port 1", "https://example.com:1/jobs", true],
    ["valid explicit port 65535", "https://example.com:65535/jobs", true],
    ["valid explicit default https port", "https://example.com:443/jobs", true],
    ["invalid port 0", "https://example.com:0/jobs", false],
    ["invalid port 65536", "https://example.com:65536/jobs", false],
    ["invalid non-numeric port", "https://example.com:abc/jobs", false],
    ["invalid empty port", "https://example.com:/jobs", false],
    ["zero-padded port is rejected", "https://example.com:00080/jobs", false],
    ["leading-zero port is rejected", "https://example.com:08/jobs", false],
    ["@ in path is allowed", "https://example.com/jobs@v2/list", true],
    ["@ in query is allowed", "https://example.com/jobs?email=a@b.com", true],
    ["IPv6 literal host is excluded by policy", "http://[::1]/feed", false],
    ["IPv6 literal host with port is excluded by policy", "http://[2001:db8::1]:8080/feed", false],
    ["valid canonical IPv4 host", "https://127.0.0.1/feed", true],
    ["valid canonical IPv4 host with port", "http://203.0.113.10:8080/feed", true],
    ["invalid IPv4 octet 999.999.999.999", "https://999.999.999.999/feed", false],
    ["invalid IPv4 octet 256.1.2.3", "https://256.1.2.3/feed", false],
    ["invalid leading-zero IPv4 is rejected (non-canonical)", "https://01.2.3.4/feed", false],
    ["invalid short IPv4 is rejected (non-canonical)", "https://1.2.3/feed", false],
    ["numeric-ending invalid hostname example.123", "https://example.123/feed", false],
    ["numeric-ending invalid hostname 999", "https://999/feed", false],
    ["hex IPv4 integer is rejected (non-canonical)", "https://0x7f000001/feed", false],
    ["hex dotted IPv4 is rejected (non-canonical)", "https://0x7f.0.0.1/feed", false],
    ["mixed hex IPv4 is rejected (non-canonical)", "https://127.0.0.0x1/feed", false],
    ["hex IPv4 with port is rejected (non-canonical)", "https://0x7f000001:8080/feed", false],
    ["empty-hex IPv4 0x is rejected (non-canonical)", "https://0x/feed", false],
    ["uppercase empty-hex IPv4 0X is rejected (non-canonical)", "https://0X/feed", false],
    ["dotted empty-hex IPv4 is rejected (non-canonical)", "https://0x.0x.0x.0x/feed", false],
    ["hostname with empty-hex final label is rejected", "https://example.0x/feed", false],
    ["hostname with hex-numeric final label is rejected", "https://example.0x7f/feed", false],
    ["hostname with hex-numeric deadbeef final label is rejected", "https://foo.0xdead/feed", false],
    ["hostname with 0xg final label is accepted (valid DNS)", "https://example.0xg/feed", true],
    ["uppercase-scheme hex IPv4 integer is rejected (non-canonical)", "HTTPS://0x7f000001/feed", false],
    ["mixed-case-scheme hex IPv4 is rejected (non-canonical)", "HtTpS://0x7f.0.0.1/feed", false],
    ["uppercase-scheme canonical URL is accepted", "HTTPS://EXAMPLE.COM/jobs?email=a@b.com", true],
    ["valid domain name", "https://example.com/feed", true],
    ["valid subdomain name", "https://api.jobs.example.com/feed", true],
    ["valid domain with digit label", "https://123.example.com/feed", true],
    ["whitespace-padded URL is rejected", " https://example.com/feed ", false],
    ["tab-padded URL is rejected", "\thttps://example.com/feed", false],
    ["valid API URL", "https://api.example.com/jobs.json", true],
    ["valid FEED URL", "http://feeds.example.com/jobs?lang=en#top", true],
  ])("%s", (_name, value, expected) => {
    expect(isUsableAbsoluteHttpUrl(value)).toBe(expected);
  });
});

describe("selection host validation", () => {
  it("rejects credentialed, malformed, and invalid-port URLs", () => {
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://ethiopianairlines.com:443@evil.test/jobs",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://user:pass@www.ethiopianairlines.com/corporate/careers",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com:8443/corporate/careers",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com:443/corporate/careers",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com:abc/corporate/careers",
      ),
    ).toBe(false);
    // Uppercase/mixed-case scheme must not bypass WEBSITE no-explicit-port policy.
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "HTTPS://www.ethiopianairlines.com:8443/jobs",
      ),
    ).toBe(false);
    expect(isApprovedAutomatedAirlineWebsiteUrl("not-a-url")).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com bad",
      ),
    ).toBe(false);
    expect(isApprovedAutomatedAirlineWebsiteUrl("")).toBe(false);
    expect(isApprovedAutomatedAirlineWebsiteUrl(null)).toBe(false);
  });

  it("rejects authority credentials but allows @ in path/query for approved WEBSITE URLs", () => {
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://token@www.ethiopianairlines.com/corporate/careers",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com/corporate/careers?email=a@b.com",
      ),
    ).toBe(true);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com/corporate/careers@v2",
      ),
    ).toBe(true);
  });

  it("rejects lookalike domains", () => {
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://ethiopianairlines.com.evil.test/jobs",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://notethiopianairlines.com/jobs",
      ),
    ).toBe(false);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://evil-ethiopianairlines.com/jobs",
      ),
    ).toBe(false);
  });

  it("accepts legitimate approved hostnames, subdomains, and query strings", () => {
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://www.ethiopianairlines.com/corporate/careers",
      ),
    ).toBe(true);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "https://careers.ethiopianairlines.com/jobs?lang=en",
      ),
    ).toBe(true);
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "http://ethiopianairlines.com/corporate/careers",
      ),
    ).toBe(true);
    // Mixed-case scheme is accepted when URL is otherwise valid/approved.
    expect(
      isApprovedAutomatedAirlineWebsiteUrl(
        "HTTPS://www.ethiopianairlines.com/jobs",
      ),
    ).toBe(true);
  });
});

describe("selection due logic", () => {
  it("uses a single captured timestamp for due comparison", () => {
    const now = new Date("2026-03-20T12:00:00.000Z");
    expect(
      isSourceDueAt(
        { lastSuccessfulCheck: null, checkFrequencyMinutes: 60 },
        now,
      ),
    ).toBe(true);
    expect(
      isSourceDueAt(
        {
          lastSuccessfulCheck: new Date("2026-03-20T11:30:00.000Z"),
          checkFrequencyMinutes: null,
        },
        now,
      ),
    ).toBe(true);
    expect(
      isSourceDueAt(
        {
          lastSuccessfulCheck: new Date("2026-03-20T10:59:59.000Z"),
          checkFrequencyMinutes: 60,
        },
        now,
      ),
    ).toBe(true);
    expect(
      isSourceDueAt(
        {
          lastSuccessfulCheck: new Date("2026-03-20T11:00:01.000Z"),
          checkFrequencyMinutes: 60,
        },
        now,
      ),
    ).toBe(false);
  });
});

describe("selection limits", () => {
  it("uses Cloudflare limit 2 and Node limit 100", () => {
    expect(DEFAULT_CLOUDFLARE_SELECTION_LIMIT).toBe(2);
    expect(DEFAULT_NODE_SELECTION_LIMIT).toBe(100);
    expect(getSelectionLimit("cloudflare")).toBe(2);
    expect(getSelectionLimit(undefined)).toBe(100);
    expect(getSelectionLimit("node")).toBe(100);
    expect(getSelectionLimit("edge")).toBe(100);
  });
});

describe("selectEligibleDueSources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [];
    mocks.getAdapterForSourceRecord.mockReturnValue({ fetchJobs: vi.fn() });
    // getDb is configured once by the runtime mock factory; clearAllMocks only
    // wipes call history, so re-assert the resolved DB for isolation.
    const db = { select: dbMocks.select, __mocks: dbMocks };
    mocks.getDb.mockResolvedValue(db);
    delete process.env.ENABLE_FACEBOOK_INGESTION;
  });

  it("uses the async database runtime (no synchronous db facade)", async () => {
    await selectEligibleDueSources({ limit: 2 });

    expect(mocks.getDb).toHaveBeenCalledTimes(1);
    expect(dbMocks.select).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    delete process.env.ENABLE_FACEBOOK_INGESTION;
  });

  it("applies SQL eligibility before LIMIT and uses exact Drizzle columns", async () => {
    const now = new Date("2026-03-20T12:00:00.000Z");

    await selectEligibleDueSources({ limit: 2, now });

    expect(dbMocks.select).toHaveBeenCalledTimes(1);
    const selection = dbMocks.select.mock.calls[0][0] as Record<string, unknown>;
    expect(selection).toEqual({
      id: sources.id,
      name: sources.name,
      sourceType: sources.sourceType,
      baseUrl: sources.baseUrl,
      lastSuccessfulCheck: sources.lastSuccessfulCheck,
      checkFrequencyMinutes: sources.checkFrequencyMinutes,
    });
    expect(selection.id).toBe(sources.id);
    expect(selection.name).toBe(sources.name);
    expect(selection.sourceType).toBe(sources.sourceType);
    expect(selection.baseUrl).toBe(sources.baseUrl);
    expect(selection.lastSuccessfulCheck).toBe(sources.lastSuccessfulCheck);
    expect(selection.checkFrequencyMinutes).toBe(sources.checkFrequencyMinutes);

    expect(dbMocks.from).toHaveBeenCalledWith(sources);
    expect(dbMocks.where).toHaveBeenCalledTimes(1);
    expect(dbMocks.orderBy).toHaveBeenCalledTimes(1);
    expect(dbMocks.limit).toHaveBeenCalledWith(2);
    expectWhereBeforeLimit();

    const { sqlText, params } = capturedWhere();
    expect(sqlText).toContain('"sources"."is_active"');
    expect(sqlText).toContain('"sources"."source_type"');
    expect(sqlText).toContain('"sources"."last_successful_check"');
    expect(sqlText).toContain('"sources"."check_frequency_minutes"');
    expect(sqlText).toContain("make_interval");
    expect(sqlText).toMatch(/~\*/);
    expect(params).toEqual(
      expect.arrayContaining([true, now, "API", "FEED", "WEBSITE"]),
    );
    expect(params).not.toContain("FACEBOOK");

    const orderArgs = dbMocks.orderBy.mock.calls[0];
    const orderSql =
      sqlToString(orderArgs[0]).sql + " " + sqlToString(orderArgs[1]).sql;
    expect(orderSql).toContain('"sources"."last_successful_check"');
    expect(orderSql).toContain('"sources"."consecutive_failures"');
    expect(orderSql).toContain("desc");
  });

  it("puts NULL, empty, whitespace-only, authority-credential, and malformed URL exclusions in SQL before LIMIT", async () => {
    await selectEligibleDueSources({ limit: 2 });

    const { sqlText, params } = capturedWhere();
    expectUrlEligibilityInSql(sqlText, params);
    expect(params).toEqual(expect.arrayContaining(["API", "FEED"]));
    expectWhereBeforeLimit();
  });

  it("allows valid explicit ports in structured URL SQL while keeping WEBSITE portless", async () => {
    await selectEligibleDueSources({ limit: 2 });

    const { sqlText, params } = capturedWhere();
    expect(params).toContain(ABSOLUTE_HTTP_URL_SQL_PATTERN);
    expect(ABSOLUTE_HTTP_URL_SQL_PATTERN).toContain("(?::(?:6553[0-5]");
    // WEBSITE remains stricter: explicit ports are excluded in its SQL branch.
    expect(sqlText).toContain("not like '%:%'");
    expect(params).toContain(AUTHORITY_SQL_PATTERN);
    expectWhereBeforeLimit();
  });

  it("uses lowercased URL extraction for mixed-case schemes before SQL guards (before LIMIT)", async () => {
    await selectEligibleDueSources({ limit: 2 });

    const { sqlText, params } = capturedWhere();
    expectWhereBeforeLimit();
    expectUrlEligibilityInSql(sqlText, params);

    // Extraction must run on lower(base_url) so HTTPS://... is matched.
    expect(sqlText).toContain('substring(lower("sources"."base_url")');
    expect(sqlText).not.toContain('substring("sources"."base_url" from $');
    // WEBSITE no-port guard must also extract from lowercased URL.
    expect(sqlText).toContain("not like '%:%'");

    const urlRe = new RegExp(ABSOLUTE_HTTP_URL_SQL_PATTERN, "i");
    const numericHexIpRe = new RegExp(NUMERIC_HEX_IP_SQL_PATTERN, "i");
    const canonicalIpv4Re = new RegExp(CANONICAL_IPV4_ONLY_SQL_PATTERN, "i");
    const hostFromUrl = (value: string): string => {
      const authority = value.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
      return authority.replace(/:[0-9]+$/, "").toLowerCase();
    };
    const authorityFromUrl = (value: string): string => {
      return (value.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0] ?? "").toLowerCase();
    };
    const sqlAccepts = (value: string): boolean => {
      if (!urlRe.test(value)) return false;
      const host = hostFromUrl(value);
      if (numericHexIpRe.test(host) && !canonicalIpv4Re.test(host)) return false;
      return true;
    };
    // Mirrors WEBSITE SQL: usable URL guard + authority has no explicit port.
    const websiteSqlAccepts = (value: string): boolean => {
      if (!sqlAccepts(value)) return false;
      return !authorityFromUrl(value).includes(":");
    };

    // Mixed-case scheme regressions (requested).
    expect(sqlAccepts("HTTPS://0x7f000001/feed")).toBe(false);
    expect(sqlAccepts("HtTpS://0x7f.0.0.1/feed")).toBe(false);
    expect(sqlAccepts("HTTPS://example.com/jobs?email=a@b.com")).toBe(true);
    expect(websiteSqlAccepts("HTTPS://www.ethiopianairlines.com/jobs")).toBe(true);
    expect(websiteSqlAccepts("HTTPS://www.ethiopianairlines.com:8443/jobs")).toBe(false);

    // Control: lowercase equivalents behave the same.
    expect(sqlAccepts("https://0x7f000001/feed")).toBe(false);
    expect(sqlAccepts("https://0x7f.0.0.1/feed")).toBe(false);
    expect(websiteSqlAccepts("https://www.ethiopianairlines.com:8443/jobs")).toBe(false);
  });

  it("SQL URL guards exclude numeric-ending/hex-IP/non-canonical hosts and bad ports before LIMIT", async () => {
    await selectEligibleDueSources({ limit: 2 });

    const { sqlText, params } = capturedWhere();
    expectWhereBeforeLimit();
    expectUrlEligibilityInSql(sqlText, params);

    // SQL-construction assertions: generated WHERE/bound params include the
    // empty-hex-suffix guard and hex-numeric final-label DNS exclusion.
    expect(NUMERIC_HEX_IP_SQL_PATTERN).toContain("0x[0-9a-f]*");
    expect(NUMERIC_HEX_IP_SQL_PATTERN).not.toContain("0x[0-9a-f]+");
    expect(ABSOLUTE_HTTP_URL_SQL_PATTERN).toContain("0x[0-9a-f]*");
    expect(params).toContain(NUMERIC_HEX_IP_SQL_PATTERN);
    expect(params).toContain(ABSOLUTE_HTTP_URL_SQL_PATTERN);

    const urlRe = new RegExp(ABSOLUTE_HTTP_URL_SQL_PATTERN, "i");
    const numericHexIpRe = new RegExp(NUMERIC_HEX_IP_SQL_PATTERN, "i");
    const canonicalIpv4Re = new RegExp(CANONICAL_IPV4_ONLY_SQL_PATTERN, "i");

    const hostFromUrl = (value: string): string => {
      const authority = value.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
      return authority.replace(/:[0-9]+$/, "").toLowerCase();
    };

    // Pattern-level simulation over generated SQL constants (not PostgreSQL runtime).
    const sqlAccepts = (value: string): boolean => {
      if (!urlRe.test(value)) return false;
      const host = hostFromUrl(value);
      if (numericHexIpRe.test(host) && !canonicalIpv4Re.test(host)) return false;
      return true;
    };

    // Valid canonical IPv4 and domains.
    expect(sqlAccepts("https://127.0.0.1/feed")).toBe(true);
    expect(sqlAccepts("http://203.0.113.10:8080/feed")).toBe(true);
    expect(sqlAccepts("https://example.com/feed")).toBe(true);
    expect(sqlAccepts("https://123.example.com/feed")).toBe(true);

    // Invalid IPv4 octets / numeric-ending hostnames must be excluded by SQL.
    expect(sqlAccepts("https://999.999.999.999/feed")).toBe(false);
    expect(sqlAccepts("https://256.1.2.3/feed")).toBe(false);
    expect(sqlAccepts("https://example.123/feed")).toBe(false);
    expect(sqlAccepts("https://999/feed")).toBe(false);
    expect(sqlAccepts("https://1.2.3/feed")).toBe(false);
    expect(sqlAccepts("https://01.2.3.4/feed")).toBe(false);

    // Hex/non-canonical numeric IP forms normalized by WHATWG URL parser.
    expect(sqlAccepts("https://0x7f000001/feed")).toBe(false);
    expect(sqlAccepts("https://0x7f.0.0.1/feed")).toBe(false);
    expect(sqlAccepts("https://127.0.0.0x1/feed")).toBe(false);
    expect(sqlAccepts("https://0x7f000001:8080/feed")).toBe(false);

    // Empty-hex-suffix numeric hosts (0x) normalized/rejected by WHATWG URL.
    expect(sqlAccepts("https://0x/feed")).toBe(false);
    expect(sqlAccepts("https://0X/feed")).toBe(false);
    expect(sqlAccepts("https://0x.0x.0x.0x/feed")).toBe(false);
    // Mixed-case scheme / uppercase-hex notation still excluded.
    expect(sqlAccepts("HTTPS://0x/feed")).toBe(false);
    expect(sqlAccepts("HTTPS://0XABC/feed")).toBe(false);

    // Hex-numeric final DNS labels rejected; valid DNS like 0xg preserved.
    expect(sqlAccepts("https://example.0x/feed")).toBe(false);
    expect(sqlAccepts("https://example.0x7f/feed")).toBe(false);
    expect(sqlAccepts("https://foo.0xdead/feed")).toBe(false);
    expect(sqlAccepts("https://example.0xg/feed")).toBe(true);
    expect(sqlAccepts("HTTPS://EXAMPLE.0x7f/feed")).toBe(false);
    expect(sqlAccepts("HTTPS://EXAMPLE.0XG/feed")).toBe(true);

    // Ports: valid explicit ports allowed; zero-padded/invalid ports excluded.
    expect(sqlAccepts("https://example.com:8443/feed")).toBe(true);
    expect(sqlAccepts("https://example.com:1/feed")).toBe(true);
    expect(sqlAccepts("https://example.com:65535/feed")).toBe(true);
    expect(sqlAccepts("https://example.com:00080/feed")).toBe(false);
    expect(sqlAccepts("https://example.com:08/feed")).toBe(false);
    expect(sqlAccepts("https://example.com:0/feed")).toBe(false);
    expect(sqlAccepts("https://example.com:65536/feed")).toBe(false);

    // Whitespace around URL is excluded by SQL guards/pattern.
    expect(sqlAccepts(" https://example.com/feed ")).toBe(false);
    expect(sqlAccepts("https://example.com/feed ")).toBe(false);

    // '@' in path/query is allowed by the URL pattern (authority checked separately).
    expect(sqlAccepts("https://example.com/jobs?email=a@b.com")).toBe(true);
    expect(sqlAccepts("https://example.com/jobs@v2/list")).toBe(true);

    // The actual SQL uses these bound params in WHERE before LIMIT.
    expect(sqlText).toContain("NOT (lower(substring(");
    expect(params).toContain(NUMERIC_HEX_IP_SQL_PATTERN);
    expect(params).toContain(CANONICAL_IPV4_ONLY_SQL_PATTERN);
  });

  it("puts the approved-airline host restriction in SQL before LIMIT", async () => {
    await selectEligibleDueSources({ limit: 2 });

    const { sqlText, params } = capturedWhere();
    expect(sqlText).toContain('"sources"."source_type"');
    expect(params).toEqual(
      expect.arrayContaining([
        expect.stringContaining("ethiopianairlines"),
      ]),
    );
    expectUrlEligibilityInSql(sqlText, params);
    expectWhereBeforeLimit();
  });

  it("includes FACEBOOK only when the flag and an adapter are available", async () => {
    process.env.ENABLE_FACEBOOK_INGESTION = "true";

    await selectEligibleDueSources({ limit: 100 });

    const { sqlText, params } = capturedWhere();
    expect(sqlText).toContain('"sources"."source_type"');
    expect(params).toEqual(expect.arrayContaining(["FACEBOOK"]));
  });

  it("omits FACEBOOK when the flag is disabled", async () => {
    await selectEligibleDueSources({ limit: 100 });

    const { params } = capturedWhere();
    expect(params).not.toContain("FACEBOOK");
  });

  it("omits FACEBOOK when the adapter is unavailable", async () => {
    process.env.ENABLE_FACEBOOK_INGESTION = "true";
    mocks.getAdapterForSourceRecord.mockReturnValue(null);

    await selectEligibleDueSources({ limit: 100 });

    const { params } = capturedWhere();
    expect(params).not.toContain("FACEBOOK");
  });

  it("keeps FACEBOOK rows only when the flag is enabled", async () => {
    const now = new Date("2026-03-20T12:00:00.000Z");
    mocks.rows = [
      {
        id: "fb-1",
        name: "Page",
        sourceType: "FACEBOOK",
        baseUrl: "https://www.facebook.com/page",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
    ];

    expect(
      (await selectEligibleDueSources({ limit: 100, now })).map((r) => r.id),
    ).toEqual([]);

    process.env.ENABLE_FACEBOOK_INGESTION = "true";
    mocks.getAdapterForSourceRecord.mockReturnValue({ fetchJobs: vi.fn() });
    expect(
      (await selectEligibleDueSources({ limit: 100, now })).map((r) => r.id),
    ).toEqual(["fb-1"]);
  });

  it("defense-in-depth filters API/FEED, WEBSITE, due, and FACEBOOK rows", async () => {
    const now = new Date("2026-03-20T12:00:00.000Z");
    mocks.rows = [
      {
        id: "api-1",
        name: "API",
        sourceType: "API",
        baseUrl: "https://example.com/feed",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "feed-1",
        name: "Feed",
        sourceType: "FEED",
        baseUrl: "http://feeds.example.com/jobs.json?lang=en",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-port-ok",
        name: "API port",
        sourceType: "API",
        baseUrl: "https://api.example.com:8443/jobs.json",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "feed-at-query-ok",
        name: "Feed @ query",
        sourceType: "FEED",
        baseUrl: "https://feeds.example.com/jobs?email=a@b.com",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-null",
        name: "Null API",
        sourceType: "API",
        baseUrl: null,
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-empty",
        name: "Empty API",
        sourceType: "API",
        baseUrl: "",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-space",
        name: "Whitespace API",
        sourceType: "API",
        baseUrl: "   ",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "feed-null",
        name: "Null Feed",
        sourceType: "FEED",
        baseUrl: null,
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "feed-blank",
        name: "Blank Feed",
        sourceType: "FEED",
        baseUrl: "  ",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-invalid",
        name: "Invalid API",
        sourceType: "API",
        baseUrl: "not-a-url",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-bad-port",
        name: "Bad port",
        sourceType: "API",
        baseUrl: "https://api.example.com:99999/jobs.json",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "api-ipv6",
        name: "IPv6",
        sourceType: "API",
        baseUrl: "http://[::1]/feed",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "feed-cred",
        name: "Creds",
        sourceType: "FEED",
        baseUrl: "https://user:pass@feeds.example.com/jobs",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "web-ok",
        name: "Airline",
        sourceType: "WEBSITE",
        baseUrl: "https://www.ethiopianairlines.com/corporate/careers",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "web-port-bad",
        name: "Airline port",
        sourceType: "WEBSITE",
        baseUrl: "https://www.ethiopianairlines.com:8443/corporate/careers",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "web-bad",
        name: "Bad",
        sourceType: "WEBSITE",
        baseUrl:
          "https://user:pass@www.ethiopianairlines.com/corporate/careers",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
      {
        id: "not-due",
        name: "Recent",
        sourceType: "API",
        baseUrl: "https://example.com/feed2",
        lastSuccessfulCheck: new Date("2026-03-20T11:30:00.000Z"),
        checkFrequencyMinutes: 60,
      },
      {
        id: "fb-disabled",
        name: "Page",
        sourceType: "FACEBOOK",
        baseUrl: "https://facebook.com/page",
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
    ];

    const result = await selectEligibleDueSources({ limit: 100, now });

    expect(result.map((row) => row.id)).toEqual([
      "api-1",
      "feed-1",
      "api-port-ok",
      "feed-at-query-ok",
      "web-ok",
    ]);
    expect(mocks.getAdapterForSourceRecord).toHaveBeenCalledWith(
      expect.objectContaining({ id: "web-ok", sourceType: "WEBSITE" }),
    );
  });
});

describe("UNFPA website selection guard", () => {
  it("accepts exact approved UNFPA host and rejects non-approved hosts", () => {
    expect(isApprovedAutomatedWebsiteUrl("https://www.unfpa.org/jobs")).toBe(true);
    expect(isApprovedAutomatedWebsiteUrl("https://www.unfpa.org")).toBe(true);
    expect(isApprovedAutomatedWebsiteUrl("https://jobs.unfpa.org")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://unfpa.org/jobs")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://example.com/jobs")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://www.unfpa.org:8443/jobs")).toBe(false);
  });

  it("keeps airline-only guard airline-only", () => {
    expect(isApprovedAutomatedAirlineWebsiteUrl("https://www.unfpa.org/jobs")).toBe(false);
    expect(isApprovedAutomatedAirlineWebsiteUrl("https://www.ethiopianairlines.com/corporate/careers")).toBe(true);
  });
});

describe("UNICEF website selection guard", () => {
  it("accepts exact approved UNICEF host and rejects non-approved hosts", () => {
    expect(isApprovedAutomatedWebsiteUrl("https://jobs.unicef.org")).toBe(true);
    expect(isApprovedAutomatedWebsiteUrl("https://jobs.unicef.org/jobs")).toBe(true);
    expect(isApprovedAutomatedWebsiteUrl("https://www.unicef.org")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://unicef.org")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://evil-jobs.unicef.org")).toBe(false);
    expect(isApprovedAutomatedWebsiteUrl("https://jobs.unicef.org:8443/jobs")).toBe(false);
  });
});
