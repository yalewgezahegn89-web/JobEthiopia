import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  ssrfFetch: vi.fn(),
  source: {
    id: "source-unicef",
    baseUrl: "https://jobs.unicef.org",
    name: "UNICEF Careers",
  } as { id: string; baseUrl: string | null; name: string } | null,
  cursorRow: { id: "source-unicef", ingestionCursor: null as unknown },
  updateReturning: [] as unknown[],
}));

vi.mock("@/db/runtime", () => ({
  getDb: (...args: unknown[]) => mocks.getDb(...args),
}));

vi.mock("@/lib/ssrf", () => ({
  ssrfFetch: (...args: unknown[]) => mocks.ssrfFetch(...args),
}));

import {
  UnicefJobsAdapter,
  advanceCursorAfterBatch,
  canonicalizeUnicefJobUrl,
  defaultUnicefCursor,
  isLeaseActive,
  parseUnicefCursor,
  parseUnicefSitemap,
  selectUnicefBatch,
  shouldRetryFailedUrl,
  withLease,
} from "../unicefJobs";

function makeDb() {
  return {
    query: {
      sources: {
        findFirst: vi.fn().mockImplementation(async () => {
          return mocks.source
            ? { ...mocks.source, ingestionCursor: mocks.cursorRow.ingestionCursor }
            : null;
        }),
      },
    },
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn().mockImplementation(async () => mocks.updateReturning),
        })),
      })),
    })),
  };
}

function okText(text: string, status = 200) {
  return { ok: status >= 200 && status < 300, status, text };
}

const sitemapXml = (urls: Array<{ loc: string; lastmod?: string }>) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) => `  <url>
    <loc>${u.loc}</loc>
    ${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}
  </url>`,
  )
  .join("\n")}
</urlset>`;

const allowAllRobots = `User-agent: *\nAllow: /\n`;
const actualUnicefRobots = `# unicef Careers Robots Txt

User-agent: bedrockbot
Disallow: /

User-agent: *
Disallow: /v1/candidate_details
Disallow: /me/
Disallow: /api/
Disallow: /pages/*/blocks/
Disallow: /jobs/search?query=
Disallow: /jobs/search?*&query=

Crawl-delay: 5

Sitemap: https://jobs.unicef.org/sitemap.xml
`;

const jobHtml = (overrides: Record<string, unknown> = {}, pageUrl?: string) => {
  const jsonLd = {
    "@context": "https://schema.org/",
    "@type": "JobPosting",
    title: "Test Job",
    description: "<p>Full description</p>",
    datePosted: "2026-12-24T00:00:00Z",
    validThrough: "2027-03-25T00:00:00Z",
    hiringOrganization: { "@type": "Organization", name: "UNICEF" },
    identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "12345" },
    directApply: true,
    jobLocation: {
      "@type": "Place",
      address: { "@type": "PostalAddress", addressLocality: "Addis Ababa", addressCountry: "ET" },
    },
    ...(pageUrl ? { url: pageUrl } : {}),
    ...overrides,
  };
  return `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head><body></body></html>`;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.source = { id: "source-unicef", baseUrl: "https://jobs.unicef.org", name: "UNICEF Careers" };
  mocks.cursorRow = { id: "source-unicef", ingestionCursor: null };
  mocks.updateReturning = [{ ingestionCursor: {} }];
  mocks.getDb.mockResolvedValue(makeDb());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("UNICEF sitemap parsing", () => {
  it("parses urlset entries, extracts lastmod, dedupes and sorts deterministically", () => {
    const entries = parseUnicefSitemap(
      sitemapXml([
        { loc: "https://jobs.unicef.org/jobs/b-job", lastmod: "2026-12-24" },
        { loc: "https://jobs.unicef.org/jobs/a-job", lastmod: "2026-12-25" },
        { loc: "https://jobs.unicef.org/jobs/b-job", lastmod: "2026-12-24" },
      ]),
    );
    expect(entries.map((e) => e.url)).toEqual([
      "https://jobs.unicef.org/jobs/a-job",
      "https://jobs.unicef.org/jobs/b-job",
    ]);
    expect(entries[0].lastmod).toContain("2026-12-25");
  });

  it("rejects non-UNICEF hosts and non-job paths", () => {
    expect(canonicalizeUnicefJobUrl("https://example.com/jobs/x")).toBeNull();
    expect(canonicalizeUnicefJobUrl("https://jobs.unicef.org/jobs/search?query=x")).toBeNull();
    expect(canonicalizeUnicefJobUrl("https://jobs.unicef.org/jobs/ok-slug")).toBe(
      "https://jobs.unicef.org/jobs/ok-slug",
    );
  });
});

describe("cursor logic", () => {
  it("validates/version-falls back to default", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(parseUnicefCursor({ v: 999 }, now).v).toBe(1);
    expect(parseUnicefCursor(null, now).type).toBe("unicef_sitemap");
  });

  it("selects next batch and wraps around", () => {
    const entries = [
      { url: "https://jobs.unicef.org/jobs/a", lastmod: null },
      { url: "https://jobs.unicef.org/jobs/b", lastmod: null },
      { url: "https://jobs.unicef.org/jobs/c", lastmod: null },
    ];
    const first = selectUnicefBatch(entries, { nextAfterUrl: null }, 2);
    expect(first.wrapped).toBe(false);
    expect(first.batch.map((e) => e.url)).toEqual([
      "https://jobs.unicef.org/jobs/a",
      "https://jobs.unicef.org/jobs/b",
    ]);

    const second = selectUnicefBatch(entries, { nextAfterUrl: "https://jobs.unicef.org/jobs/b" }, 2);
    expect(second.wrapped).toBe(true);
    expect(second.batch.map((e) => e.url)).toEqual([
      "https://jobs.unicef.org/jobs/c",
      "https://jobs.unicef.org/jobs/a",
    ]);
  });

  it("advances past failed URLs and allows retry in later cycle", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const cursor = defaultUnicefCursor(now);
    const batch = [
      { url: "https://jobs.unicef.org/jobs/a", lastmod: null },
      { url: "https://jobs.unicef.org/jobs/b", lastmod: null },
    ];
    const failed = new Map([["https://jobs.unicef.org/jobs/a", "HTTP 202"]]);
    const next = advanceCursorAfterBatch(cursor, batch, false, now, failed);
    expect(next.nextAfterUrl).toBe("https://jobs.unicef.org/jobs/b");
    expect(next.failures["https://jobs.unicef.org/jobs/a"]?.attempts).toBe(1);
    expect(shouldRetryFailedUrl(next.failures["https://jobs.unicef.org/jobs/a"], next.cycle)).toBe(false);
    expect(shouldRetryFailedUrl(next.failures["https://jobs.unicef.org/jobs/a"], next.cycle + 1)).toBe(true);
  });

  it("wrap increments cycle", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const cursor = { ...defaultUnicefCursor(now), cycle: 2 };
    const next = advanceCursorAfterBatch(cursor, [{ url: "https://jobs.unicef.org/jobs/a", lastmod: null }], true, now, new Map());
    expect(next.cycle).toBe(3);
  });

  it("lease active/expired behavior", () => {
    const now = new Date("2026-01-01T00:10:00Z");
    const cursor = withLease(defaultUnicefCursor(now), "owner1", now, 60_000);
    expect(isLeaseActive(cursor, now)).toBe(true);
    expect(isLeaseActive(cursor, new Date("2026-01-01T00:11:01Z"))).toBe(false);
  });
});

describe("UnicefJobsAdapter", () => {
  it("rejects non-UNICEF source host (exact allowlist)", async () => {
    mocks.source = { id: "source-unicef", baseUrl: "https://example.com", name: "Bad" };
    const res = await new UnicefJobsAdapter().fetchJobs("source-unicef");
    expect(res).toEqual({ success: false, error: "Source host is not an approved UNICEF host" });
    expect(mocks.ssrfFetch).not.toHaveBeenCalled();
  });

  it("parses sitemap, fetches bounded detail pages, maps JobPosting JSON-LD, enforces delay", async () => {
    vi.useFakeTimers();
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/a-job", lastmod: "2026-12-25" },
      { loc: "https://jobs.unicef.org/jobs/b-job", lastmod: "2026-12-24" },
    ]);

    // findFirst calls: 1) adapter source load, 2) claim cursor read
    const db = {
      query: {
        sources: {
          findFirst: vi.fn()
            .mockResolvedValueOnce(mocks.source) // adapter source load
            .mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }), // claim read
        },
      },
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([{ ingestionCursor: {}, id: "source-unicef" }]),
          })),
        })),
      })),
    };
    mocks.getDb.mockResolvedValue(db);

    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url === "https://jobs.unicef.org/robots.txt") return okText(actualUnicefRobots);
      if (url === "https://jobs.unicef.org/sitemap.xml") return okText(sitemap);
      if (url.endsWith("/jobs/a-job")) return okText(jobHtml({ title: "A Job" }, "https://jobs.unicef.org/jobs/a-job"));
      if (url.endsWith("/jobs/b-job")) return okText(jobHtml({ title: "B Job", identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "999" } }, "https://jobs.unicef.org/jobs/b-job"));
      return { ok: false, status: 404, text: "" };
    });

    const sleepCalls: number[] = [];
    const adapter = new UnicefJobsAdapter({
      crawlDelayMs: 5000,
      now: () => new Date("2026-01-01T00:00:00Z"),
      sleep: async (ms) => { sleepCalls.push(ms); },
    });

    const res = await adapter.fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs).toHaveLength(2);
    expect(res.jobs[0].title).toBe("A Job");
    expect(res.jobs[0].sourceUrl).toBe("https://jobs.unicef.org/jobs/a-job");
    expect(res.jobs[0].applicationUrl).toBe("https://jobs.unicef.org/jobs/a-job");
    expect(res.jobs[0].externalId).toBe("12345");
    expect(res.jobs[1].externalId).toBe("999");
    expect(res.jobs[0].deadline).toBe("2027-03-25T00:00:00.000Z");
    expect(sleepCalls).toEqual([5000]); // between detail pages only
  });

  it("handles HTTP 202 / malformed JSON-LD by advancing cursor (no fabricated jobs)", async () => {
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/bad-job", lastmod: "2026-12-25" },
      { loc: "https://jobs.unicef.org/jobs/good-job", lastmod: "2026-12-24" },
    ]);
    const db = {
      query: {
        sources: {
          findFirst: vi.fn()
            .mockResolvedValueOnce(mocks.source)
            .mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }),
        },
      },
      update: vi.fn(() => ({
        set: vi.fn((value: { ingestionCursor?: unknown }) => ({
          where: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: value.ingestionCursor }]),
          })),
        })),
      })),
    };
    mocks.getDb.mockResolvedValue(db);

    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      if (url.endsWith("/jobs/bad-job")) return { ok: true, status: 202, text: "" };
      if (url.endsWith("/jobs/good-job")) return okText(jobHtml({ title: "Good Job" }, "https://jobs.unicef.org/jobs/good-job"));
      return { ok: false, status: 404, text: "" };
    });

    const res = await new UnicefJobsAdapter({ crawlDelayMs: 0, now: () => new Date("2026-01-01T00:00:00Z"), sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs.map((j) => j.title)).toEqual(["Good Job"]);

    // save call should have advanced past bad+good
    expect(db.update).toHaveBeenCalled();
  });

  it("returns no jobs when lease is active (concurrent run)", async () => {
    const activeCursor = withLease(defaultUnicefCursor(new Date("2026-01-01T00:00:00Z")), "other", new Date("2026-01-01T00:00:00Z"), 60_000);
    const db = {
      query: {
        sources: {
          findFirst: vi.fn()
            .mockResolvedValueOnce(mocks.source) // adapter source load
            .mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: activeCursor }), // claim read
        },
      },
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([]) })) })),
      })),
    };
    mocks.getDb.mockResolvedValue(db);

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:30Z") }).fetchJobs("source-unicef");
    expect(res).toEqual({ success: true, jobs: [] });
    expect(mocks.ssrfFetch).not.toHaveBeenCalled();
  });

  it("reclaims abandoned expired lease", async () => {
    const expired = withLease(defaultUnicefCursor(new Date("2026-01-01T00:00:00Z")), "old", new Date("2026-01-01T00:00:00Z"), 60_000);
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/a-job", lastmod: "2026-12-25" }]);
    const db = {
      query: {
        sources: {
          findFirst: vi.fn()
            .mockResolvedValueOnce(mocks.source) // adapter source load
            .mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: expired }), // claim read sees expired
        },
      },
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: {} }]),
          })),
        })),
      })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({}, url));
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:05:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs.length).toBe(1);
  });

  it("treats missing validThrough as unknown (null), not open", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/a-job" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({ validThrough: "not-a-date" }, url));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs[0].deadline).toBeNull();
  });

  it("rejects HTTP 202/204/206 detail responses and advances cursor (retry in later cycle)", async () => {
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/a-202" },
      { loc: "https://jobs.unicef.org/jobs/b-204" },
      { loc: "https://jobs.unicef.org/jobs/c-206" },
    ]);
    const saved: Array<{ ingestionCursor?: unknown }> = [];
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn((v: { ingestionCursor?: unknown }) => { saved.push(v); return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: v.ingestionCursor }]) })) }; }) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      if (url.endsWith("/jobs/a-202")) return { ok: true, status: 202, text: "pending" };
      if (url.endsWith("/jobs/b-204")) return { ok: true, status: 204, text: "" };
      if (url.endsWith("/jobs/c-206")) return { ok: true, status: 206, text: "partial" };
      return { ok: false, status: 404, text: "" };
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs).toHaveLength(0);
    const cursor = saved[saved.length - 1]?.ingestionCursor as {
      nextAfterUrl: string | null;
      cycle: number;
      failures: Record<string, { attempts: number; lastCycle: number; lastAt: string; reason: string }>;
    };
    expect(cursor.nextAfterUrl).toBe("https://jobs.unicef.org/jobs/c-206");
    expect(cursor.failures["https://jobs.unicef.org/jobs/a-202"].reason).toContain("202");
    expect(cursor.failures["https://jobs.unicef.org/jobs/b-204"].reason).toContain("204");
    expect(cursor.failures["https://jobs.unicef.org/jobs/c-206"].reason).toContain("206");
    // Batch wrapped to a new cycle; failure was recorded in previous cycle, so it is eligible now.
    expect(cursor.cycle).toBe(1);
    expect(cursor.failures["https://jobs.unicef.org/jobs/a-202"].lastCycle).toBe(0);
    expect(shouldRetryFailedUrl(cursor.failures["https://jobs.unicef.org/jobs/a-202"], cursor.cycle)).toBe(true);
  });

  it("does not fetch sitemap/detail when robots.txt disallows and fails closed on robots 5xx/network errors", async () => {
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return { ok: false, status: 503, text: "" };
      if (url.includes("sitemap")) return okText(sitemapXml([{ loc: "https://jobs.unicef.org/jobs/a-job" }]));
      return okText(jobHtml({}, url));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toContain("robots");
    // Only robots was fetched
    expect(mocks.ssrfFetch).toHaveBeenCalledTimes(1);
    expect(mocks.ssrfFetch.mock.calls[0][0]).toContain("/robots.txt");
  });

  it("fails closed when robots.txt fetch has network error", async () => {
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) throw new Error("timeout");
      return okText(sitemapXml([]));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(false);
    expect(mocks.ssrfFetch).toHaveBeenCalledTimes(1);
  });

  it("treats missing robots.txt (404) as unrestricted per RFC 9309", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/a-job" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return { ok: false, status: 404, text: "not found" };
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({}, url));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs).toHaveLength(1);
  });

  it("skips disallowed detail URL (robots) without fetching it and advances cursor", async () => {
    const robots = `User-agent: *\nDisallow: /jobs/blocked\n`;
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/blocked-job" },
      { loc: "https://jobs.unicef.org/jobs/ok-job" },
    ]);
    const saved: Array<{ ingestionCursor?: unknown }> = [];
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn((v: { ingestionCursor?: unknown }) => { saved.push(v); return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: v.ingestionCursor }]) })) }; }) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(robots);
      if (url.includes("sitemap")) return okText(sitemap);
      if (url.endsWith("/jobs/blocked-job")) throw new Error("should not fetch disallowed URL");
      if (url.endsWith("/jobs/ok-job")) return okText(jobHtml({ title: "OK Job" }, "https://jobs.unicef.org/jobs/ok-job"));
      return { ok: false, status: 404, text: "" };
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs.map(j => j.title)).toEqual(["OK Job"]);
    const cursor = saved[saved.length - 1]?.ingestionCursor as {
      failures: Record<string, { reason: string }>;
    };
    expect(cursor.failures["https://jobs.unicef.org/jobs/blocked-job"].reason).toContain("disallowed_by_robots");
  });

  it("enforces crawl-delay larger than 5 seconds from robots", async () => {
    const robots = `User-agent: *\nAllow: /\nCrawl-delay: 7\n`;
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/a-job" },
      { loc: "https://jobs.unicef.org/jobs/b-job" },
    ]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(robots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({}, url));
    });
    const sleeps: number[] = [];
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 5000, sleep: async (ms) => { sleeps.push(ms); } }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    expect(sleeps).toEqual([7000]);
  });

  it("uses existing 5-second minimum delay when robots has no crawl-delay", async () => {
    const robots = `User-agent: *\nAllow: /\n`;
    const sitemap = sitemapXml([
      { loc: "https://jobs.unicef.org/jobs/a-job" },
      { loc: "https://jobs.unicef.org/jobs/b-job" },
    ]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(robots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({}, url));
    });
    const sleeps: number[] = [];
    await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async (ms) => { sleeps.push(ms); } }).fetchJobs("source-unicef");
    expect(sleeps).toEqual([5000]);
  });

  it("rejects cross-host redirect by passing UNICEF hostname allowlist to ssrfFetch", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/a-job" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string, opts?: { isAllowedHostname?: (h: string) => boolean; headers?: Record<string, string>; httpsOnly?: boolean }) => {
      if (url.endsWith("/robots.txt")) {
        expect(opts?.httpsOnly).toBe(true);
        expect(opts?.isAllowedHostname?.("jobs.unicef.org")).toBe(true);
        return okText(actualUnicefRobots);
      }
      if (url.includes("sitemap")) {
        // simulate ssrfFetch enforcing allowlist on redirect target by throwing
        expect(opts?.httpsOnly).toBe(true);
        expect(opts?.isAllowedHostname?.("jobs.unicef.org")).toBe(true);
        expect(opts?.isAllowedHostname?.("evil.example")).toBe(false);
        return okText(sitemap);
      }
      expect(opts?.httpsOnly).toBe(true);
      expect(opts?.isAllowedHostname?.("jobs.unicef.org")).toBe(true);
      expect(opts?.headers?.["user-agent"]).toContain("JobEthiopiaBot/1.0");
      return okText(jobHtml({}, url));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
  });

  it("disallowed sitemap URL fails closed before sitemap fetch", async () => {
    const robots = `User-agent: *\nDisallow: /sitemap.xml\n`;
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(robots);
      if (url.includes("sitemap.xml")) throw new Error("should not fetch disallowed sitemap");
      return { ok: false, status: 404, text: "" };
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toContain("disallowed");
    expect(mocks.ssrfFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects JSON-LD posting whose URL identifies a different vacancy and records retryable failure", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/4-kyrgyzstan" }]);
    const saved: Array<{ ingestionCursor?: unknown }> = [];
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn((v: { ingestionCursor?: unknown }) => { saved.push(v); return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: v.ingestionCursor }]) })) }; }) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      // JSON-LD points to a different vacancy URL.
      return okText(jobHtml({ title: "Lao PDR vacancy", url: "https://jobs.unicef.org/jobs/advocacy-specialist-lao-pdr" }, "https://jobs.unicef.org/jobs/advocacy-specialist-lao-pdr"));
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs).toHaveLength(0);
    const cursor = saved[saved.length - 1]?.ingestionCursor as { failures: Record<string, { attempts: number; lastCycle: number; lastAt: string; reason: string }>; cycle: number };
    expect(cursor.failures["https://jobs.unicef.org/jobs/4-kyrgyzstan"].reason).toContain("No JobPosting matched the fetched detail page URL");
    expect(shouldRetryFailedUrl(cursor.failures["https://jobs.unicef.org/jobs/4-kyrgyzstan"], cursor.cycle)).toBe(true);
  });

  it("does not ingest unrelated posting when page contains multiple JobPosting objects", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/4-kyrgyzstan" }]);
    const saved: Array<{ ingestionCursor?: unknown }> = [];
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn((v: { ingestionCursor?: unknown }) => { saved.push(v); return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef", ingestionCursor: v.ingestionCursor }]) })) }; }) })),
    };
    mocks.getDb.mockResolvedValue(db);
    const wrong = {
      "@context": "https://schema.org/",
      "@type": "JobPosting",
      title: "Wrong Vacancy",
      description: "<p>Wrong</p>",
      datePosted: "2026-12-24T00:00:00Z",
      validThrough: "2027-03-25T00:00:00Z",
      hiringOrganization: { "@type": "Organization", name: "UNICEF" },
      identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "99999" },
      url: "https://jobs.unicef.org/jobs/other-vacancy",
    };
    const right = {
      "@context": "https://schema.org/",
      "@type": "JobPosting",
      title: "Kyrgyzstan Vacancy",
      description: "<p>Right</p>",
      datePosted: "2026-12-24T00:00:00Z",
      validThrough: "2027-03-25T00:00:00Z",
      hiringOrganization: { "@type": "Organization", name: "UNICEF" },
      identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "597655" },
      url: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    };
    const html = `<html><head>
      <script type="application/ld+json">${JSON.stringify(wrong)}</script>
      <script type="application/ld+json">${JSON.stringify(right)}</script>
    </head></html>`;
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(html);
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].title).toBe("Kyrgyzstan Vacancy");
    expect(res.jobs[0].sourceUrl).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
    expect(res.jobs[0].applicationUrl).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
    expect(res.jobs[0].externalId).toBe("597655");
    expect(saved.length).toBeGreaterThan(0);
  });

  it("does not allow generic source label to become externalId; falls back to canonical detail URL", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/4-kyrgyzstan" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      // identifier.name is a generic label and there is no value.
      return okText(jobHtml({ identifier: { "@type": "PropertyValue", name: "unicef Careers" } }, "https://jobs.unicef.org/jobs/4-kyrgyzstan"));
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].externalId).toBe("unicef:detail:https://jobs.unicef.org/jobs/4-kyrgyzstan");
    expect(res.jobs[0].sourceUrl).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
  });

  it("rejects same-host applicationUrl pointing to a different vacancy when @id matches detail page (no wrong URL persisted)", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/4-kyrgyzstan" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      // @id matches fetched detail page, url is absent, but applicationUrl points to a different UNICEF vacancy.
      const wrongApply = "https://jobs.unicef.org/jobs/advocacy-specialist-no-3-ta-139901-vientiane-lao-pdr";
      return okText(jobHtml({
        "@id": "https://jobs.unicef.org/jobs/4-kyrgyzstan",
        url: undefined,
        applicationUrl: wrongApply,
        title: "Kyrgyzstan Vacancy",
        identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "597655" },
      }));
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].title).toBe("Kyrgyzstan Vacancy");
    expect(res.jobs[0].sourceUrl).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
    expect(res.jobs[0].applicationUrl).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
    expect(res.jobs[0].applicationUrl).not.toContain("lao-pdr");
  });

  it("does not use unknown label-only PropertyValue as externalId; falls back to canonical detail URL", async () => {
    const sitemap = sitemapXml([{ loc: "https://jobs.unicef.org/jobs/4-kyrgyzstan" }]);
    const db = {
      query: { sources: { findFirst: vi.fn().mockResolvedValueOnce(mocks.source).mockResolvedValueOnce({ id: "source-unicef", ingestionCursor: null }) } },
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: "source-unicef" }]) })) })) })),
    };
    mocks.getDb.mockResolvedValue(db);
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return okText(allowAllRobots);
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({ identifier: { "@type": "PropertyValue", name: "Totally Unknown Label" } }, "https://jobs.unicef.org/jobs/4-kyrgyzstan"));
    });

    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].externalId).toBe("unicef:detail:https://jobs.unicef.org/jobs/4-kyrgyzstan");
  });
});

describe("schemaOrgJobPosting identifier extraction", () => {
  it("prefers PropertyValue value over name for externalId", async () => {
    const { parseSchemaOrgJobPostingBody } = await import("../schemaOrgJobPosting");
    const body = JSON.stringify({
      "@context": "https://schema.org/",
      "@type": "JobPosting",
      title: "T",
      description: "D",
      hiringOrganization: { name: "UNICEF" },
      identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "12345" },
      url: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    });
    const parsed = parseSchemaOrgJobPostingBody(body, {
      sourceId: "s1",
      sourceName: "UNICEF Careers",
      baseUrl: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    }, { canonicalPageUrl: "https://jobs.unicef.org/jobs/4-kyrgyzstan" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.jobs[0].externalId).toBe("12345");
  });

  it("uses numeric/value identifier and does not fall back to label", async () => {
    const { parseSchemaOrgJobPostingBody } = await import("../schemaOrgJobPosting");
    const body = JSON.stringify({
      "@context": "https://schema.org/",
      "@type": "JobPosting",
      title: "T",
      description: "D",
      hiringOrganization: { name: "UNICEF" },
      identifier: { "@type": "PropertyValue", name: "Some Random Label", value: 597655 },
      url: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    });
    const parsed = parseSchemaOrgJobPostingBody(body, {
      sourceId: "s1",
      sourceName: "UNICEF Careers",
      baseUrl: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.jobs[0].externalId).toBe("597655");
  });

  it("does not use PropertyValue name as externalId when value is missing", async () => {
    const { parseSchemaOrgJobPostingBody } = await import("../schemaOrgJobPosting");
    const body = JSON.stringify({
      "@context": "https://schema.org/",
      "@type": "JobPosting",
      title: "T",
      description: "D",
      hiringOrganization: { name: "UNICEF" },
      identifier: { "@type": "PropertyValue", name: "Some Random Label" },
      url: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    });
    const parsed = parseSchemaOrgJobPostingBody(body, {
      sourceId: "s1",
      sourceName: "UNICEF Careers",
      baseUrl: "https://jobs.unicef.org/jobs/4-kyrgyzstan",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // no value -> parser must not use label; falls back to URL
    expect(parsed.jobs[0].externalId).toBe("https://jobs.unicef.org/jobs/4-kyrgyzstan");
  });
});
