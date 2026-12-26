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

const jobHtml = (overrides: Record<string, unknown> = {}) => {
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
      if (url === "https://jobs.unicef.org/sitemap.xml") return okText(sitemap);
      if (url.endsWith("/jobs/a-job")) return okText(jobHtml({ title: "A Job" }));
      if (url.endsWith("/jobs/b-job")) return okText(jobHtml({ title: "B Job", identifier: { "@type": "PropertyValue", name: "Requisition ID", value: "999" } }));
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
      if (url.includes("sitemap")) return okText(sitemap);
      if (url.endsWith("/jobs/bad-job")) return { ok: false, status: 202, text: "" };
      if (url.endsWith("/jobs/good-job")) return okText(jobHtml({ title: "Good Job" }));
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
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml());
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
      if (url.includes("sitemap")) return okText(sitemap);
      return okText(jobHtml({ validThrough: "not-a-date" }));
    });
    const res = await new UnicefJobsAdapter({ now: () => new Date("2026-01-01T00:00:00Z"), crawlDelayMs: 0, sleep: async () => {} }).fetchJobs("source-unicef");
    expect(res.success).toBe(true);
    if (res.success) expect(res.jobs[0].deadline).toBeNull();
  });
});
