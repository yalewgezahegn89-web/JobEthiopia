import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  ssrfFetch: vi.fn(),
  source: {
    id: "source-unfpa",
    baseUrl: "https://www.unfpa.org/jobs",
    name: "UNFPA Careers",
  } as { id: string; baseUrl: string | null; name: string } | null,
}));

vi.mock("@/db/runtime", () => ({
  getDb: (...args: unknown[]) => mocks.getDb(...args),
}));

vi.mock("@/lib/ssrf", () => ({
  ssrfFetch: (...args: unknown[]) => mocks.ssrfFetch(...args),
}));

import {
  UnfpaJobsAdapter,
  buildDetailUrl,
  buildListingUrl,
  buildUnfpaJobUrl,
  htmlToPlainText,
  parseUnfpaDetail,
  parseUnfpaListingPage,
  toRawJob,
} from "../unfpaJobs";

function okJson(data: unknown) {
  return { ok: true, status: 200, text: JSON.stringify(data) };
}

const listingPage = (records: unknown[], totalJobsCount: number, offset = 0) => ({
  items: [
    {
      TotalJobsCount: totalJobsCount,
      requisitionList: records,
    },
  ],
  count: 1,
  hasMore: false,
  limit: 200,
  offset,
  links: [],
});

const listingRecord = (overrides: Record<string, unknown> = {}) => ({
  Id: "38274",
  Title: "UNFPA Programme Finance Associate",
  PostedDate: "2026-12-24",
  PostingEndDate: "2027-01-08",
  PrimaryLocation: "Chisinau, Republic of Moldova",
  ...overrides,
});

const detailPayload = (overrides: Record<string, unknown> = {}) => ({
  items: [
    {
      Id: "38274",
      RequisitionId: "300004217868123",
      Title: "UNFPA Programme Finance Associate",
      PrimaryLocation: "Chisinau, Republic of Moldova",
      ExternalPostedStartDate: "2026-12-24T10:07:19+00:00",
      ExternalPostedEndDate: "2027-01-08T22:00:00+00:00",
      PostingEndDate: null,
      ExternalDescriptionStr: "<p>Full <strong>description</strong></p>",
      ExternalResponsibilitiesStr: "<ul><li>Do work</li></ul>",
      ExternalQualificationsStr: "<p>Degree required</p>",
      ShortDescriptionStr: "<p>Short</p>",
      ...overrides,
    },
  ],
  count: 1,
  hasMore: false,
  limit: 25,
  offset: 0,
  links: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.source = {
    id: "source-unfpa",
    baseUrl: "https://www.unfpa.org/jobs",
    name: "UNFPA Careers",
  };
  mocks.getDb.mockResolvedValue({
    query: {
      sources: {
        findFirst: vi.fn().mockImplementation(async () => mocks.source),
      },
    },
  });
});

describe("UNFPA adapter helpers", () => {
  it("builds canonical job URL using verified Oracle CE route", () => {
    expect(buildUnfpaJobUrl("38274")).toBe(
      "https://estm.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2003/job/38274",
    );
  });

  it("builds listing and detail URLs with finder params", () => {
    const listing = buildListingUrl(10, 5);
    expect(listing).toContain("/hcmRestApi/resources/latest/recruitingCEJobRequisitions?");
    expect(listing).toContain("onlyData=true");
    expect(listing).toContain("expand=requisitionList.secondaryLocations");
    expect(listing).toContain("finder=findReqs");
    expect(listing).toContain("siteNumber%3DCX_2003");
    expect(listing).toContain("limit%3D5");
    expect(listing).toContain("offset%3D10");

    const detail = buildDetailUrl("38274");
    expect(detail).toContain("/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?");
    expect(detail).toContain("finder=ById");
    expect(detail).toContain("Id%3D%2238274%22");
    expect(detail).toContain("siteNumber%3DCX_2003");
  });

  it("sanitizes HTML to plain text", () => {
    expect(htmlToPlainText("<p>Hello <strong>world</strong></p><script>alert(1)</script>")).toBe("Hello world");
  });
});

describe("parseUnfpaListingPage", () => {
  it("extracts nested requisitionList and total count", () => {
    const parsed = parseUnfpaListingPage(
      listingPage([listingRecord(), listingRecord({ Id: "2", Title: "Two" })], 47),
    );
    expect(parsed?.totalJobsCount).toBe(47);
    expect(parsed?.records).toHaveLength(2);
    expect(parsed?.records[0]).toMatchObject({
      id: "38274",
      title: "UNFPA Programme Finance Associate",
      primaryLocation: "Chisinau, Republic of Moldova",
    });
  });

  it("returns null for malformed response shape", () => {
    expect(parseUnfpaListingPage({ items: [] })).toBeNull();
    expect(parseUnfpaListingPage({ nope: true })).toBeNull();
    expect(parseUnfpaListingPage(null)).toBeNull();
  });
});

describe("parseUnfpaDetail", () => {
  it("extracts detail fields and HTML descriptions", () => {
    const parsed = parseUnfpaDetail(detailPayload());
    expect(parsed).toMatchObject({
      id: "38274",
      requisitionId: "300004217868123",
      externalPostedEndDate: "2027-01-08T22:00:00.000Z",
      externalPostedStartDate: "2026-12-24T10:07:19.000Z",
    });
    expect(parsed?.description).toContain("Full description");
    expect(parsed?.responsibilities).toContain("Do work");
    expect(parsed?.qualifications).toContain("Degree required");
  });

  it("returns null for malformed detail", () => {
    expect(parseUnfpaDetail({ items: [] })).toBeNull();
    expect(parseUnfpaDetail({})).toBeNull();
  });
});

describe("toRawJob", () => {
  it("uses ExternalPostedEndDate as primary deadline and listing PostingEndDate as fallback", () => {
    const listing = parseUnfpaListingPage(listingPage([listingRecord({ PostingEndDate: "2027-01-01" })], 1))!.records[0];
    const detail = parseUnfpaDetail(detailPayload({ ExternalPostedEndDate: "2027-02-01T00:00:00Z", PostingEndDate: "2027-03-01" }));
    const job = toRawJob(listing, detail, "source-unfpa");
    expect(job?.deadline).toBe("2027-02-01T00:00:00.000Z");

    const detailNoExternal = parseUnfpaDetail(detailPayload({ ExternalPostedEndDate: null, PostingEndDate: "2027-03-01T00:00:00Z" }));
    const jobFallback = toRawJob(listing, detailNoExternal, "source-unfpa");
    expect(jobFallback?.deadline).toBe("2027-01-01T00:00:00.000Z");
  });

  it("keeps missing deadline null (never inferred as open)", () => {
    const listing = parseUnfpaListingPage(listingPage([listingRecord({ PostingEndDate: null })], 1))!.records[0];
    const detail = parseUnfpaDetail(detailPayload({ ExternalPostedEndDate: null, PostingEndDate: null }));
    const job = toRawJob(listing, detail, "source-unfpa");
    expect(job?.deadline).toBeNull();
  });

  it("returns null when no usable description is available (no fabricated job)", () => {
    const listing = parseUnfpaListingPage(listingPage([listingRecord()], 1))!.records[0];
    const detail = parseUnfpaDetail(detailPayload({ ExternalDescriptionStr: null, ShortDescriptionStr: null }));
    expect(toRawJob(listing, detail, "source-unfpa")).toBeNull();
  });
});

describe("UnfpaJobsAdapter", () => {
  it("maps listing+detail to RawJobInput with stable identifiers and canonical URL", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([listingRecord()], 1)))
      .mockResolvedValueOnce(okJson(detailPayload()));

    const adapter = new UnfpaJobsAdapter();
    const result = await adapter.fetchJobs("source-unfpa");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      title: "UNFPA Programme Finance Associate",
      organizationName: "UNFPA",
      locationName: "Chisinau, Republic of Moldova",
      sourceId: "source-unfpa",
      externalId: "unfpa:38274:req:300004217868123",
      sourceUrl: "https://estm.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2003/job/38274",
      applicationUrl: "https://estm.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2003/job/38274",
      postedAt: "2026-12-24T10:07:19.000Z",
      deadline: "2027-01-08T22:00:00.000Z",
    });
    expect(result.jobs[0].description).toContain("Full description");
    expect(result.jobs[0].responsibilities).toContain("Do work");
    expect(result.jobs[0].requirements).toContain("Degree required");
  });

  it("paginates using finder offset and stops at TotalJobsCount", async () => {
    const page1 = listingPage(
      Array.from({ length: 10 }, (_, i) => listingRecord({ Id: String(i + 1), Title: `Job ${i + 1}` })),
      12,
      0,
    );
    const page2 = listingPage(
      [listingRecord({ Id: "11", Title: "Job 11" }), listingRecord({ Id: "12", Title: "Job 12" })],
      12,
      10,
    );

    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.includes("recruitingCEJobRequisitions")) {
        if (url.includes("offset%3D0")) return okJson(page1);
        if (url.includes("offset%3D10")) return okJson(page2);
        return okJson(listingPage([], 12, 20));
      }
      const m = url.match(/Id%3D%22(\d+)%22/);
      const id = m?.[1] ?? "x";
      return okJson(detailPayload({ Id: id, RequisitionId: `req-${id}`, Title: `Job ${id}`, ExternalDescriptionStr: `<p>Desc ${id}</p>` }));
    });

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.jobs).toHaveLength(12);

    const listingCalls = mocks.ssrfFetch.mock.calls.filter(([u]) => String(u).includes("recruitingCEJobRequisitions"));
    expect(listingCalls).toHaveLength(2);
    expect(String(listingCalls[0][0])).toContain("offset%3D0");
    expect(String(listingCalls[1][0])).toContain("offset%3D10");
  });

  it("handles detail request failures without fabricating jobs", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([listingRecord({ Id: "1" }), listingRecord({ Id: "2", Title: "Second" })], 2)))
      .mockResolvedValueOnce({ ok: false, status: 500, text: "" })
      .mockResolvedValueOnce(okJson(detailPayload({ Id: "2", RequisitionId: "r2", Title: "Second", ExternalDescriptionStr: "<p>Second desc</p>" })));

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].externalId).toBe("unfpa:2:req:r2");
  });

  it("rejects mismatched detail ID and does not leak mismatched detail content", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([listingRecord({ Id: "111", Title: "Listing Vacancy" })], 1)))
      // Detail belongs to a different vacancy.
      .mockResolvedValueOnce(okJson(detailPayload({
        Id: "999",
        RequisitionId: "wrong-req",
        Title: "Wrong Vacancy",
        ExternalDescriptionStr: "<p>Wrong description</p>",
        ExternalResponsibilitiesStr: "<p>Wrong responsibilities</p>",
        ExternalQualificationsStr: "<p>Wrong qualifications</p>",
      })));

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("detail extraction failed");
    expect(result.error).toContain("1");
    expect(result.error).not.toContain("Wrong");
    expect(result.error).not.toContain("999");
  });

  it("fails when all detail requests fail/mismatch/malformed (no misleading empty success)", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([
        listingRecord({ Id: "1", Title: "One" }),
        listingRecord({ Id: "2", Title: "Two" }),
      ], 2)))
      .mockResolvedValueOnce({ ok: false, status: 500, text: "" }) // network/HTTP failure
      .mockResolvedValueOnce(okJson({ nope: true })); // malformed detail

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toMatch(/UNFPA detail extraction failed for all 2 listing record\(s\)/);
  });

  it("returns success with zero jobs for a legitimate empty listing", async () => {
    mocks.ssrfFetch.mockResolvedValueOnce(okJson(listingPage([], 0)));

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result).toEqual({ success: true, jobs: [] });
  });

  it("keeps partial valid extraction when another detail is mismatched", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([
        listingRecord({ Id: "1", Title: "Good Vacancy" }),
        listingRecord({ Id: "2", Title: "Other Vacancy" }),
      ], 2)))
      .mockResolvedValueOnce(okJson(detailPayload({ Id: "999", RequisitionId: "wrong", Title: "Wrong", ExternalDescriptionStr: "<p>Wrong</p>" })))
      .mockResolvedValueOnce(okJson(detailPayload({ Id: "2", RequisitionId: "r2", Title: "Other Vacancy", ExternalDescriptionStr: "<p>Good desc</p>" })));

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].title).toBe("Other Vacancy");
    expect(result.jobs[0].externalId).toBe("unfpa:2:req:r2");
    expect(result.jobs[0].description).toContain("Good desc");
  });

  it("fails when listings exist but every detail lacks usable description", async () => {
    mocks.ssrfFetch
      .mockResolvedValueOnce(okJson(listingPage([listingRecord({ Id: "1" })], 1)))
      .mockResolvedValueOnce(okJson(detailPayload({ Id: "1", ExternalDescriptionStr: null, ShortDescriptionStr: null })));

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toMatch(/UNFPA detail extraction failed for all 1 listing record\(s\)/);
  });

  it("does not return empty success when page 0 details all fail and page 1 listing request fails", async () => {
    const page0 = listingPage(
      Array.from({ length: 10 }, (_, i) => listingRecord({ Id: String(i + 1), Title: `Job ${i + 1}` })),
      11,
      0,
    );
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.includes("recruitingCEJobRequisitions")) {
        if (url.includes("offset%3D0")) return okJson(page0);
        if (url.includes("offset%3D10")) return { ok: false, status: 500, text: "" }; // page 1 fails
        return okJson(listingPage([], 11, 20));
      }
      // all page 0 detail requests fail
      return { ok: false, status: 500, text: "" };
    });

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    if (result.success) {
      throw new Error("Expected adapter failure, but extraction succeeded");
    }
    expect(result.error).toContain("before any usable vacancy was extracted");
    expect(result.error).toContain("HTTP 500");
  });

  it("does not return empty success when page 0 details all fail and page 1 listing is malformed", async () => {
    const page0 = listingPage(
      Array.from({ length: 10 }, (_, i) => listingRecord({ Id: String(i + 1), Title: `Job ${i + 1}` })),
      11,
      0,
    );
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.includes("recruitingCEJobRequisitions")) {
        if (url.includes("offset%3D0")) return okJson(page0);
        if (url.includes("offset%3D10")) return okJson({ nope: true }); // malformed page 1
        return okJson(listingPage([], 11, 20));
      }
      // all page 0 detail requests fail
      return { ok: false, status: 500, text: "" };
    });

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("before any usable vacancy was extracted");
    expect(result.error).toContain("Invalid UNFPA listing response shape");
  });

  it("preserves valid jobs when page 1 listing fails after partial extraction", async () => {
    const page0 = listingPage(
      Array.from({ length: 10 }, (_, i) => listingRecord({ Id: String(i + 1), Title: `Job ${i + 1}` })),
      11,
      0,
    );
    mocks.ssrfFetch.mockImplementation(async (url: string) => {
      if (url.includes("recruitingCEJobRequisitions")) {
        if (url.includes("offset%3D0")) return okJson(page0);
        if (url.includes("offset%3D10")) return { ok: false, status: 500, text: "" };
        return okJson(listingPage([], 11, 20));
      }
      const m = url.match(/Id%3D%22(\d+)%22/);
      const id = m?.[1] ?? "x";
      // first detail succeeds, rest fail
      if (id === "1") {
        return okJson(detailPayload({ Id: "1", RequisitionId: "r1", Title: "Job 1", ExternalDescriptionStr: "<p>Desc 1</p>" }));
      }
      return { ok: false, status: 500, text: "" };
    });

    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].externalId).toBe("unfpa:1:req:r1");
  });

  it("returns failure for malformed listing response", async () => {
    mocks.ssrfFetch.mockResolvedValueOnce(okJson({ nope: true }));
    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result).toEqual({ success: false, error: "Invalid UNFPA listing response shape" });
  });

  it("rejects non-UNFPA hosts (exact allowlist)", async () => {
    mocks.source = { id: "source-unfpa", baseUrl: "https://example.com/jobs", name: "Bad" };
    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result).toEqual({ success: false, error: "Source host is not an approved UNFPA host" });
    expect(mocks.ssrfFetch).not.toHaveBeenCalled();
  });

  it("rejects UNFPA subdomain that is not exact approved host", async () => {
    mocks.source = { id: "source-unfpa", baseUrl: "https://jobs.unfpa.org", name: "Bad" };
    const result = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(result).toEqual({ success: false, error: "Source host is not an approved UNFPA host" });
  });

  it("is stable across repeated ingestion (same externalId/url)", async () => {
    const setup = () => {
      mocks.ssrfFetch
        .mockResolvedValueOnce(okJson(listingPage([listingRecord()], 1)))
        .mockResolvedValueOnce(okJson(detailPayload()));
    };
    setup();
    const a = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    setup();
    const b = await new UnfpaJobsAdapter().fetchJobs("source-unfpa");
    expect(a.success && b.success).toBe(true);
    if (!a.success || !b.success) return;
    expect(a.jobs[0].externalId).toBe(b.jobs[0].externalId);
    expect(a.jobs[0].sourceUrl).toBe(b.jobs[0].sourceUrl);
    expect(a.jobs[0].applicationUrl).toBe(b.jobs[0].applicationUrl);
  });
});
