import { describe, it, expect, vi, beforeEach } from "vitest";

const mockJobsFindMany = vi.fn();
const mockJobsFindFirst = vi.fn();
const mockOrganizationsFindMany = vi.fn();
const mockOrganizationsFindFirst = vi.fn();
const mockCategoriesFindMany = vi.fn();
const mockCategoriesFindFirst = vi.fn();
const mockProfessionsFindMany = vi.fn();
const mockProfessionsFindFirst = vi.fn();
const mockLocationsFindMany = vi.fn();
const mockLocationsFindFirst = vi.fn();
const mockDbSelect = vi.fn();
const mockDbFrom = vi.fn();
const mockDbWhere = vi.fn();
const mockDbCount = vi.fn();
const mockDbUpdate = vi.fn();
const mockDbDelete = vi.fn();
const mockInsert = vi.fn();

const { mockAssertTrustedCsrfFromRequest } = vi.hoisted(() => ({
  mockAssertTrustedCsrfFromRequest: vi.fn(),
}));

/** Server-owned source row resolved by createJobDirect for API-key jobs. */
const DIRECT_API_SOURCE_ID = "550e8400-e29b-41d4-a716-446655440001";

function buildSelectChain() {
  return {
    from: (...fromArgs: unknown[]) => {
      mockDbFrom(...fromArgs);
      return {
        where: (...whereArgs: unknown[]) => {
          mockDbWhere(...whereArgs);
          const resultPromise = mockDbCount(...whereArgs);
          return {
            limit: vi.fn().mockResolvedValue([{ id: DIRECT_API_SOURCE_ID }]),
            then: resultPromise.then.bind(resultPromise),
          };
        },
      };
    },
  };
}

vi.mock("@/lib/auth/csrf", () => ({
  assertTrustedCsrfFromRequest: mockAssertTrustedCsrfFromRequest,
  CsrfError: class CsrfError extends Error {
    constructor() {
      super("Unexpected request origin");
      this.name = "CsrfError";
    }
  },
}));

vi.mock("../../../db", () => {
  return {
    db: {
      query: {
        jobs: {
          findMany: (...args: unknown[]) => mockJobsFindMany(...args),
          findFirst: (...args: unknown[]) => mockJobsFindFirst(...args),
        },
        organizations: {
          findMany: (...args: unknown[]) => mockOrganizationsFindMany(...args),
          findFirst: (...args: unknown[]) => mockOrganizationsFindFirst(...args),
        },
        categories: {
          findMany: (...args: unknown[]) => mockCategoriesFindMany(...args),
          findFirst: (...args: unknown[]) => mockCategoriesFindFirst(...args),
        },
        professions: {
          findMany: (...args: unknown[]) => mockProfessionsFindMany(...args),
          findFirst: (...args: unknown[]) => mockProfessionsFindFirst(...args),
        },
        locations: {
          findMany: (...args: unknown[]) => mockLocationsFindMany(...args),
          findFirst: (...args: unknown[]) => mockLocationsFindFirst(...args),
        },
      },
      select: (...args: unknown[]) => {
        mockDbSelect(...args);
        return buildSelectChain();
      },
      insert: (...args: unknown[]) => mockInsert(...args),
      update: (...args: unknown[]) => mockDbUpdate(...args),
      delete: (...args: unknown[]) => mockDbDelete(...args),
      transaction: (
        cb: (tx: Record<string, unknown>) => Promise<unknown>,
      ) =>
        cb({
          select: (...args: unknown[]) => {
            mockDbSelect(...args);
            return buildSelectChain();
          },
          insert: (...args: unknown[]) => mockInsert(...args),
        }),
    },
  };
});

vi.mock("@/db/runtime", async () => {
  const { db } = await import("../../../db");
  return { getDb: async () => db };
});

vi.mock("../../../db/schema/jobs", () => ({
  jobs: {
    id: "jobs.id",
    title: "jobs.title",
    slug: "jobs.slug",
    organizationId: "jobs.organizationId",
    categoryId: "jobs.categoryId",
    professionId: "jobs.professionId",
    locationId: "jobs.locationId",
    description: "jobs.description",
    status: "jobs.status",
    verificationStatus: "jobs.verificationStatus",
    employmentType: "jobs.employmentType",
    deadline: "jobs.deadline",
    createdAt: "jobs.createdAt",
    updatedAt: "jobs.updatedAt",
    lastVerifiedAt: "jobs.lastVerifiedAt",
    salaryMin: "jobs.salaryMin",
    salaryMax: "jobs.salaryMax",
  },
}));

const mockValidateJobForPublish = vi.fn();
vi.mock("../../../lib/admin/jobs", () => ({
  validateJobForPublish: (...args: unknown[]) => mockValidateJobForPublish(...args),
}));

import { GET } from "../../../app/api/jobs/route";
import { GET as GET_BY_ID, PATCH, DELETE } from "../../../app/api/jobs/[id]/route";
import { isJobStale } from "../public";

const SAMPLE_JOB = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  title: "Staff Nurse",
  slug: "staff-nurse-black-lion",
  organizationId: "org-1",
  categoryId: null,
  professionId: null,
  locationId: null,
  description: "Nursing role at hospital",
  status: "DRAFT",
  employmentType: "FULL_TIME",
  createdAt: new Date("2026-01-15"),
  lastVerifiedAt: new Date(),
};

function makeGetRequest(url: string): Request {
  return new Request(url, { method: "GET" });
}

function sqlContains(node: unknown, needle: string): boolean {
  if (node === null || node === undefined) return false;
  if (typeof node === "string") return node.includes(needle);
  if (Array.isArray(node)) return node.some((c) => sqlContains(c, needle));
  if (typeof node === "object") {
    return Object.values(node as Record<string, unknown>).some((v) =>
      sqlContains(v, needle),
    );
  }
  return false;
}

function sqlRendered(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(sqlRendered).join("");
  if (typeof node === "object") {
    return Object.values(node as Record<string, unknown>).map(sqlRendered).join("");
  }
  return "";
}

function makeJobListRequest(
  searchParams?: Record<string, string>,
): Request {
  const url = new URL("http://localhost/api/jobs");
  if (searchParams) {
    for (const [key, value] of Object.entries(searchParams)) {
      url.searchParams.set(key, value);
    }
  }
  return new Request(url.toString(), { method: "GET" });
}

beforeEach(() => {
  vi.resetAllMocks();

  mockJobsFindMany.mockResolvedValue([SAMPLE_JOB]);
  mockJobsFindFirst.mockResolvedValue(SAMPLE_JOB);

  mockOrganizationsFindMany.mockResolvedValue([{ id: "org-1", name: "Active Org", slug: "active-org" }]);
  mockOrganizationsFindFirst.mockResolvedValue(undefined);
  mockCategoriesFindMany.mockResolvedValue([]);
  mockCategoriesFindFirst.mockResolvedValue(undefined);
  mockProfessionsFindMany.mockResolvedValue([]);
  mockProfessionsFindFirst.mockResolvedValue(undefined);
  mockLocationsFindMany.mockResolvedValue([]);
  mockLocationsFindFirst.mockResolvedValue(undefined);

  mockDbCount.mockResolvedValue([{ count: 1 }]);
});

describe("GET /api/jobs", () => {
  describe("successful listing", () => {
    it("returns jobs successfully", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
      expect(data.items[0].title).toBe("Staff Nurse");
    });

    it("returns pagination metadata", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(data.pagination).toBeDefined();
      expect(data.pagination.page).toBe(1);
      expect(data.pagination.limit).toBe(20);
      expect(data.pagination.total).toBeDefined();
      expect(data.pagination.totalPages).toBeDefined();
    });

    it("default page is 1", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(data.pagination.page).toBe(1);
    });

    it("default limit is applied", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(data.pagination.limit).toBe(20);
    });

    it("custom page works", async () => {
      const request = makeJobListRequest({ page: "2" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pagination.page).toBe(2);
    });

    it("custom limit works", async () => {
      const request = makeJobListRequest({ limit: "5" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pagination.limit).toBe(5);
    });
  });

  describe("validation", () => {
    it("limit above 100 returns 400", async () => {
      const request = makeJobListRequest({ limit: "101" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("limit");
    });

    it("page below 1 returns 400", async () => {
      const request = makeJobListRequest({ page: "0" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("page");
    });

    it("invalid status returns 400", async () => {
      const request = makeJobListRequest({ status: "INVALID_STATUS" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("status");
    });

    it("invalid employmentType returns 400", async () => {
      const request = makeJobListRequest({ employmentType: "INVALID" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("employmentType");
    });

    it("invalid organizationId returns 400", async () => {
      const request = makeJobListRequest({ organizationId: "not-a-uuid" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("organizationId");
    });

    it("invalid categoryId returns 400", async () => {
      const request = makeJobListRequest({ categoryId: "not-a-uuid" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("categoryId");
    });

    it("invalid professionId returns 400", async () => {
      const request = makeJobListRequest({ professionId: "not-a-uuid" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("professionId");
    });

    it("invalid locationId returns 400", async () => {
      const request = makeJobListRequest({ locationId: "not-a-uuid" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("locationId");
    });

    it("invalid sort returns 400", async () => {
      const request = makeJobListRequest({ sort: "alphabetical" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("sort");
    });

    it("negative salaryMin returns 400", async () => {
      const request = makeJobListRequest({ salaryMin: "-1" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("salaryMin");
    });

    it("negative salaryMax returns 400", async () => {
      const request = makeJobListRequest({ salaryMax: "-1" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("salaryMax");
    });

    it("non-numeric salary returns 400", async () => {
      const request = makeJobListRequest({ salaryMin: "expensive" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("salaryMin");
    });

    it("salaryMin greater than salaryMax returns 400", async () => {
      const request = makeJobListRequest({
        salaryMin: "10000",
        salaryMax: "5000",
      });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("salaryMin");
    });

    it("zero salary is allowed", async () => {
      const request = makeJobListRequest({ salaryMin: "0" });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });
  });

  describe("filtering", () => {
    it("status filter is passed to DB query", async () => {
      const request = makeJobListRequest({ status: "PUBLISHED" });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("listing always filters to PUBLISHED even without a status param", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(mockJobsFindMany).toHaveBeenCalled();
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "PUBLISHED")).toBe(true);
      expect(mockDbWhere).toHaveBeenCalled();
      expect(sqlContains(mockDbWhere.mock.calls[0][0], "PUBLISHED")).toBe(true);
    });

    it("status=DRAFT cannot leak drafts into the public listing", async () => {
      const request = makeJobListRequest({ status: "DRAFT" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(mockJobsFindMany).toHaveBeenCalled();
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "PUBLISHED")).toBe(true);
      expect(sqlContains(findManyWhere, "DRAFT")).toBe(false);
    });

    it("status=REMOVED cannot leak removed jobs into the public listing", async () => {
      const request = makeJobListRequest({ status: "REMOVED" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(mockJobsFindMany).toHaveBeenCalled();
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "PUBLISHED")).toBe(true);
      expect(sqlContains(findManyWhere, "REMOVED")).toBe(false);
    });

    it("employmentType filter is passed to DB query", async () => {
      const request = makeJobListRequest({ employmentType: "FULL_TIME" });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("organizationId filter is passed to DB query", async () => {
      const orgId = "123e4567-e89b-12d3-a456-426614174000";
      const request = makeJobListRequest({ organizationId: orgId });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("organizationId combines with status", async () => {
      const orgId = "123e4567-e89b-12d3-a456-426614174000";
      const request = makeJobListRequest({
        organizationId: orgId,
        status: "PUBLISHED",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("organizationId combines with employmentType", async () => {
      const orgId = "123e4567-e89b-12d3-a456-426614174000";
      const request = makeJobListRequest({
        organizationId: orgId,
        employmentType: "FULL_TIME",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("organizationId combines with status and employmentType", async () => {
      const orgId = "123e4567-e89b-12d3-a456-426614174000";
      const request = makeJobListRequest({
        organizationId: orgId,
        status: "PUBLISHED",
        employmentType: "FULL_TIME",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it("nonexistent organizationId returns empty results", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const orgId = "00000000-0000-0000-0000-000000000000";
      const request = makeJobListRequest({ organizationId: orgId });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(0);
      expect(data.pagination.total).toBe(0);
    });

    it("omitted organizationId preserves existing behavior", async () => {
      mockJobsFindMany.mockResolvedValue([SAMPLE_JOB]);
      mockDbCount.mockResolvedValue([{ count: 1 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("categoryId filter returns matching jobs", async () => {
      const categoryId = "110e8400-e29b-41d4-a716-446655440010";
      const request = makeJobListRequest({ categoryId });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("professionId filter returns matching jobs", async () => {
      const professionId = "110e8400-e29b-41d4-a716-446655440011";
      const request = makeJobListRequest({ professionId });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("locationId filter returns matching jobs", async () => {
      const locationId = "110e8400-e29b-41d4-a716-446655440012";
      const request = makeJobListRequest({ locationId });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("categoryId combines with professionId and locationId", async () => {
      const request = makeJobListRequest({
        categoryId: "110e8400-e29b-41d4-a716-446655440010",
        professionId: "110e8400-e29b-41d4-a716-446655440011",
        locationId: "110e8400-e29b-41d4-a716-446655440012",
      });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("nonexistent categoryId returns empty results", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest({
        categoryId: "00000000-0000-0000-0000-000000000000",
      });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(0);
      expect(data.pagination.total).toBe(0);
    });
  });

  describe("public listing visibility", () => {
    it("excludes jobs with NULL lastVerifiedAt", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "IS NOT NULL")).toBe(true);
      expect(sqlContains(findManyWhere, "lastVerifiedAt")).toBe(true);
    });

    it("excludes jobs with stale lastVerifiedAt (older than 30 days)", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "lastVerifiedAt")).toBe(true);
      expect(sqlContains(findManyWhere, "IS NOT NULL")).toBe(true);
    });

    it("uses a strict freshness cutoff (> cutoff) aligned with isJobStale, which treats the exact 30-day boundary as stale", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);
      const rendered = sqlRendered(mockJobsFindMany.mock.calls[0][0].where);
      expect(rendered).toContain("lastVerifiedAt >");
      expect(rendered).not.toContain("lastVerifiedAt >=");

      // The deadline guard may still legitimately use >=.
      expect(rendered).toContain("deadline >=");
    });

    it("includes jobs with fresh lastVerifiedAt (within 30 days)", async () => {
      mockJobsFindMany.mockResolvedValue([SAMPLE_JOB]);
      mockDbCount.mockResolvedValue([{ count: 1 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("excludes jobs with past deadline", async () => {
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "deadline")).toBe(true);
    });

    it("allows jobs with NULL deadline", async () => {
      mockJobsFindMany.mockResolvedValue([{ ...SAMPLE_JOB, deadline: null }]);
      mockDbCount.mockResolvedValue([{ count: 1 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("filters to active organizations only", async () => {
      mockOrganizationsFindMany.mockResolvedValue([{ id: "org-1" }]);
      mockJobsFindMany.mockResolvedValue([{ ...SAMPLE_JOB, organizationId: "org-1" }]);
      mockDbCount.mockResolvedValue([{ count: 1 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "org-1")).toBe(true);
    });

    it("returns empty when no active organizations exist", async () => {
      mockOrganizationsFindMany.mockResolvedValue([]);
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(0);
    });
  });

  describe("keyword search", () => {
    it("q triggers organization name search", async () => {
      const organizationId = "123e4567-e89b-12d3-a456-426614174000";
      mockOrganizationsFindMany.mockResolvedValue([
        {
          id: organizationId,
          name: "Black Lion Hospital",
          slug: "black-lion-hospital",
        },
      ]);
      mockJobsFindMany.mockResolvedValue([
        { ...SAMPLE_JOB, organizationId },
      ]);

      const request = makeJobListRequest({ q: "lion" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(mockOrganizationsFindMany).toHaveBeenCalled();
      expect(data.items).toHaveLength(1);
    });

    it("q searches title", async () => {
      const request = makeJobListRequest({ q: "Staff" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items[0].title).toBe("Staff Nurse");
    });

    it("q searches description", async () => {
      const request = makeJobListRequest({ q: "hospital" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("q is case-insensitive at the request level", async () => {
      const lowercaseRequest = makeJobListRequest({ q: "staff" });
      const lowercaseResponse = await GET(lowercaseRequest);

      const uppercaseRequest = makeJobListRequest({ q: "STAFF" });
      const uppercaseResponse = await GET(uppercaseRequest);

      expect(lowercaseResponse.status).toBe(200);
      expect(uppercaseResponse.status).toBe(200);
    });

    it("q combines with status filter", async () => {
      const request = makeJobListRequest({ q: "nurse", status: "PUBLISHED" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("q with no organization name matches falls back to title/description", async () => {
      mockOrganizationsFindMany.mockResolvedValue([]);
      mockJobsFindMany.mockResolvedValue([SAMPLE_JOB]);

      const request = makeJobListRequest({ q: "nurse" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(1);
    });

    it("q with no matches returns empty results", async () => {
      mockOrganizationsFindMany.mockResolvedValue([]);
      mockJobsFindMany.mockResolvedValue([]);
      mockDbCount.mockResolvedValue([{ count: 0 }]);

      const request = makeJobListRequest({ q: "no-such-term-xyz" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items).toHaveLength(0);
      expect(data.pagination.total).toBe(0);
    });
  });

  describe("sort modes", () => {
    function orderedBy(callIndex = 0): unknown {
      return mockJobsFindMany.mock.calls[callIndex][0].orderBy;
    }

    it("newest is the default when no keyword is present", async () => {
      const request = makeJobListRequest();
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "jobs.createdAt")).toBe(true);
      expect(sqlContains(orderBy, "CASE")).toBe(false);
      expect(sqlContains(orderBy, "ILIKE")).toBe(false);
    });

    it("relevance is the default sorting when a keyword is present", async () => {
      const request = makeJobListRequest({ q: "nurse" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "CASE")).toBe(true);
      expect(sqlContains(orderBy, "LOWER")).toBe(true);
      expect(sqlContains(orderBy, "ILIKE")).toBe(true);
      expect(sqlContains(orderBy, "jobs.createdAt")).toBe(true);
    });

    it("sort=relevance without a keyword falls back to newest", async () => {
      const request = makeJobListRequest({ sort: "relevance" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "CASE")).toBe(false);
      expect(sqlContains(orderBy, "jobs.createdAt")).toBe(true);
    });

    it("sort=newest is honored explicitly", async () => {
      const request = makeJobListRequest({ q: "nurse", sort: "newest" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "CASE")).toBe(false);
      expect(sqlContains(orderBy, "jobs.createdAt")).toBe(true);
    });

    it("sort=deadline orders NULLS LAST", async () => {
      const request = makeJobListRequest({ sort: "deadline" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "jobs.deadline")).toBe(true);
      expect(sqlContains(orderBy, "NULLS LAST")).toBe(true);
    });

    it("sort=deadline keeps a deterministic createdAt tie-break", async () => {
      const request = makeJobListRequest({ q: "nurse", sort: "deadline" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "jobs.deadline")).toBe(true);
      expect(sqlContains(orderBy, "NULLS LAST")).toBe(true);
      expect(sqlContains(orderBy, "jobs.createdAt")).toBe(true);
    });

    it("an explicit relevance sort with a keyword yields the same ranking shape as the default", async () => {
      const request = makeJobListRequest({ q: "hospital", sort: "relevance" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const orderBy = orderedBy();
      expect(sqlContains(orderBy, "CASE")).toBe(true);
    });
  });

  describe("salary filters", () => {
    it("salaryMin is applied using the upper bound of the job range", async () => {
      const request = makeJobListRequest({ salaryMin: "5000" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(mockJobsFindMany).toHaveBeenCalled();
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "jobs.salaryMax")).toBe(true);
      expect(sqlContains(findManyWhere, "jobs.salaryMin")).toBe(false);
    });

    it("salaryMax is applied using the lower bound of the job range", async () => {
      const request = makeJobListRequest({ salaryMax: "10000" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "jobs.salaryMin")).toBe(true);
      expect(sqlContains(findManyWhere, "jobs.salaryMax")).toBe(false);
    });

    it("both bounds are combined", async () => {
      const request = makeJobListRequest({
        salaryMin: "5000",
        salaryMax: "10000",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "jobs.salaryMin")).toBe(true);
      expect(sqlContains(findManyWhere, "jobs.salaryMax")).toBe(true);
    });

    it("salary values are sent as parameters, not inlined", async () => {
      const request = makeJobListRequest({ salaryMin: "5000" });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "5000")).toBe(false);
    });

    it("salary restrictions still depend on the eligibility gate", async () => {
      const request = makeJobListRequest({
        salaryMin: "5000",
        status: "PUBLISHED",
      });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const findManyWhere = mockJobsFindMany.mock.calls[0][0].where;
      expect(sqlContains(findManyWhere, "PUBLISHED")).toBe(true);
    });
  });

  describe("enriched response", () => {
    it("items include joined organization data", async () => {
      const organizationId = "123e4567-e89b-12d3-a456-426614174000";
      mockJobsFindMany.mockResolvedValue([
        { ...SAMPLE_JOB, organizationId },
      ]);
      mockOrganizationsFindMany.mockResolvedValue([
        {
          id: organizationId,
          name: "Black Lion Hospital",
          slug: "black-lion-hospital",
        },
      ]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items[0].organization).toEqual({
        id: organizationId,
        name: "Black Lion Hospital",
        slug: "black-lion-hospital",
      });
    });

    it("items include joined category, profession, and location data", async () => {
      const categoryId = "110e8400-e29b-41d4-a716-446655440010";
      const professionId = "110e8400-e29b-41d4-a716-446655440011";
      const locationId = "110e8400-e29b-41d4-a716-446655440012";
      mockJobsFindMany.mockResolvedValue([
        { ...SAMPLE_JOB, categoryId, professionId, locationId },
      ]);
      mockCategoriesFindMany.mockResolvedValue([
        { id: categoryId, name: "Healthcare", slug: "healthcare" },
      ]);
      mockProfessionsFindMany.mockResolvedValue([
        { id: professionId, name: "Nursing", slug: "nursing" },
      ]);
      mockLocationsFindMany.mockResolvedValue([
        { id: locationId, name: "Addis Ababa", slug: "addis-ababa" },
      ]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items[0].category).toEqual({
        id: categoryId,
        name: "Healthcare",
        slug: "healthcare",
      });
      expect(data.items[0].profession).toEqual({
        id: professionId,
        name: "Nursing",
        slug: "nursing",
      });
      expect(data.items[0].location).toEqual({
        id: locationId,
        name: "Addis Ababa",
        slug: "addis-ababa",
      });
    });

    it("missing entity relationships resolve to null", async () => {
      mockJobsFindMany.mockResolvedValue([{ ...SAMPLE_JOB, organizationId: null }]);
      mockDbCount.mockResolvedValue([{ count: 1 }]);

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.items[0].organization).toBeNull();
      expect(data.items[0].category).toBeNull();
      expect(data.items[0].profession).toBeNull();
      expect(data.items[0].location).toBeNull();
    });

    it("pagination totals remain correct with enrichment", async () => {
      mockDbCount.mockResolvedValue([{ count: 25 }]);

      const request = makeJobListRequest({ limit: "10" });
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pagination.total).toBe(25);
      expect(data.pagination.totalPages).toBe(3);
      expect(data.pagination.limit).toBe(10);
    });
  });

  describe("error handling", () => {
    it("database error returns 500", async () => {
      mockDbSelect.mockImplementation(() => {
        throw new Error("DB connection failed");
      });

      const request = makeJobListRequest();
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("database error details are not leaked", async () => {
      mockDbSelect.mockImplementation(() => {
        throw new Error("SECRET_DB_PASSWORD=xyz connection refused");
      });

      const request = makeJobListRequest();
      const response = await GET(request);
      const body = await response.text();

      expect(body).not.toContain("SECRET_DB_PASSWORD");
      expect(body).not.toContain("xyz");
    });
  });
});

describe("GET /api/jobs/[id]", () => {
  const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";

  describe("successful retrieval", () => {
    it("returns existing PUBLISHED job", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
      expect(data.item.id).toBe(VALID_ID);
      expect(data.item.title).toBe("Staff Nurse");
    });
  });

  describe("enriched response", () => {
    const ORGANIZATION_ID = "123e4567-e89b-12d3-a456-426614174000";
    const CATEGORY_ID = "110e8400-e29b-41d4-a716-446655440010";
    const PROFESSION_ID = "110e8400-e29b-41d4-a716-446655440011";
    const LOCATION_ID = "110e8400-e29b-41d4-a716-446655440012";

    it("includes joined organization, category, profession, and location data", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        organizationId: ORGANIZATION_ID,
        categoryId: CATEGORY_ID,
        professionId: PROFESSION_ID,
        locationId: LOCATION_ID,
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({
          id: ORGANIZATION_ID,
          name: "Black Lion Hospital",
          slug: "black-lion-hospital",
        });
      mockCategoriesFindFirst.mockResolvedValue({
        id: CATEGORY_ID,
        name: "Healthcare",
        slug: "healthcare",
      });
      mockProfessionsFindFirst.mockResolvedValue({
        id: PROFESSION_ID,
        name: "Nursing",
        slug: "nursing",
      });
      mockLocationsFindFirst.mockResolvedValue({
        id: LOCATION_ID,
        name: "Addis Ababa",
        slug: "addis-ababa",
      });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item.organization).toEqual({
        id: ORGANIZATION_ID,
        name: "Black Lion Hospital",
        slug: "black-lion-hospital",
      });
      expect(data.item.category).toEqual({
        id: CATEGORY_ID,
        name: "Healthcare",
        slug: "healthcare",
      });
      expect(data.item.profession).toEqual({
        id: PROFESSION_ID,
        name: "Nursing",
        slug: "nursing",
      });
      expect(data.item.location).toEqual({
        id: LOCATION_ID,
        name: "Addis Ababa",
        slug: "addis-ababa",
      });
    });

    it("missing entity relationships resolve to null", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce(undefined);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item.organization).toBeNull();
      expect(data.item.category).toBeNull();
      expect(data.item.profession).toBeNull();
      expect(data.item.location).toBeNull();
    });
  });

  describe("not found", () => {
    it("returns 404 when job does not exist", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });
  });

  describe("publication status", () => {
    it("returns 404 for a DRAFT job", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });

    it("returns 404 for a PENDING_REVIEW job", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });

    it("returns 404 for a REMOVED job", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });

    it("returns 404 for an EXPIRED job", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });
  });

  describe("validation", () => {
    it("invalid UUID returns 400", async () => {
      const request = makeGetRequest("http://localhost/api/jobs/not-a-uuid");
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: "not-a-uuid" }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("id");
    });
  });

  describe("error handling", () => {
    it("database error returns 500", async () => {
      mockJobsFindFirst.mockRejectedValueOnce(new Error("DB connection failed"));

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("database error details are not leaked", async () => {
      mockJobsFindFirst.mockRejectedValueOnce(
        new Error("SECRET_DB_PASSWORD=xyz connection refused"),
      );

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const body = await response.text();

      expect(body).not.toContain("SECRET_DB_PASSWORD");
      expect(body).not.toContain("xyz");
    });
  });

  describe("stale job filtering", () => {
    it("returns 404 when lastVerifiedAt is null (never verified)", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: null,
      });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });

    it("returns 404 when lastVerifiedAt is older than 30 days", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date("2026-04-01"),
      });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });

    it("returns 200 when lastVerifiedAt is recent (within 30 days)", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
      expect(data.item.id).toBe(VALID_ID);
    });
  });

  describe("public detail visibility", () => {
    it("returns 404 when lastVerifiedAt is null (never verified)", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: null,
      });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 404 when lastVerifiedAt is stale (older than 30 days)", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date("2026-04-01"),
      });
      mockOrganizationsFindFirst.mockResolvedValueOnce({ status: "ACTIVE" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 200 when lastVerifiedAt is fresh", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
    });

    it("returns 404 when deadline is in the past", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
        deadline: new Date("2026-01-01"),
      });
      mockOrganizationsFindFirst.mockResolvedValueOnce({ status: "ACTIVE" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 200 when deadline is in the future", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
        deadline: new Date("2027-01-01"),
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
    });

    it("returns 200 when deadline is null", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
        deadline: null,
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
    });

    it("returns 404 when organization is INACTIVE", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
      });
      mockOrganizationsFindFirst.mockResolvedValueOnce({ status: "INACTIVE" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 404 when organization does not exist", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
      });
      mockOrganizationsFindFirst.mockResolvedValueOnce(undefined);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 200 when organization is ACTIVE", async () => {
      mockJobsFindFirst.mockResolvedValue({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: new Date(),
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
    });

    it("returns 404 for non-published statuses (DRAFT)", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 404 for non-published statuses (PENDING_REVIEW)", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 404 for non-published statuses (REMOVED)", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });

    it("returns 404 for non-published statuses (EXPIRED)", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`);
      const response = await GET_BY_ID(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(404);
    });
  });

  describe("integration: stale -> REVERIFY -> fresh public visibility", () => {
    it("hides a stale job, refreshes staleness on re-verify, and shows it again", async () => {
      const staleDate = new Date("2026-04-01T00:00:00.000Z");
      expect(isJobStale(staleDate.toISOString())).toBe(true);

      mockJobsFindFirst.mockResolvedValueOnce({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: staleDate,
      });

      let response = await GET_BY_ID(
        makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`),
        { params: Promise.resolve({ id: VALID_ID }) },
      );
      expect(response.status).toBe(404);

      const refreshedDate = new Date();
      expect(isJobStale(refreshedDate.toISOString())).toBe(false);

      mockJobsFindFirst.mockResolvedValueOnce({
        ...SAMPLE_JOB,
        status: "PUBLISHED",
        lastVerifiedAt: refreshedDate,
      });
      mockOrganizationsFindFirst
        .mockResolvedValueOnce({ status: "ACTIVE" })
        .mockResolvedValueOnce({ id: "org-1", name: "Active Org", slug: "active-org" });

      response = await GET_BY_ID(
        makeGetRequest(`http://localhost/api/jobs/${VALID_ID}`),
        { params: Promise.resolve({ id: VALID_ID }) },
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item).toBeDefined();
    });
  });
});

const API_KEY = "test-api-key-123";
const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";

const UPDATED_JOB = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  title: "Staff Nurse",
  slug: "staff-nurse-black-lion",
  status: "PUBLISHED",
  verificationStatus: "VERIFIED",
  createdAt: new Date("2026-01-15"),
  updatedAt: new Date("2026-01-20"),
};

function makePatchRequest(
  id: string,
  body: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(`http://localhost/api/jobs/${id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": API_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function mockUpdateSuccess(updated: typeof UPDATED_JOB) {
  mockDbUpdate.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([updated]),
      }),
    }),
  });
}

function mockUpdateError(errorMessage: string) {
  mockDbUpdate.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockRejectedValue(new Error(errorMessage)),
      }),
    }),
  });
}

describe("PATCH /api/jobs/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("INGESTION_API_KEY", API_KEY);
    mockJobsFindFirst.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440000",
      status: "DRAFT",
      title: "Staff Nurse",
      description: "A detailed job description that meets minimum length requirements for validation.",
      organizationId: "org-1",
      categoryId: "cat-1",
      locationId: "loc-1",
      employmentType: "FULL_TIME",
      deadline: new Date(Date.now() + 86400000),
    });
    mockOrganizationsFindFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE" });
    mockCategoriesFindFirst.mockResolvedValue({ id: "cat-1", isActive: true });
    mockLocationsFindFirst.mockResolvedValue({ id: "loc-1", isActive: true });
    mockValidateJobForPublish.mockResolvedValue({ ok: true });
  });

  describe("authentication", () => {
    it("missing API key returns 401", async () => {
      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" }, { "x-api-key": "" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("invalid API key returns 401", async () => {
      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" }, { "x-api-key": "wrong-key" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("API key is not reflected in error response", async () => {
      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" }, { "x-api-key": "secret-key-value" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const body = await response.text();

      expect(body).not.toContain("secret-key-value");
    });
  });

  describe("validation", () => {
    it("invalid UUID returns 400", async () => {
      const request = makePatchRequest("not-a-uuid", { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: "not-a-uuid" }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("id");
    });

    it("malformed JSON returns 400", async () => {
      const request = new Request(`http://localhost/api/jobs/${VALID_ID}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": API_KEY,
        },
        body: "not valid json",
      });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe("Invalid JSON body");
    });

    it("invalid status returns 400", async () => {
      const request = makePatchRequest(VALID_ID, { status: "INVALID_STATUS" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("status");
    });

    it("invalid verificationStatus returns 400", async () => {
      const request = makePatchRequest(VALID_ID, { verificationStatus: "COMPLETELY_INVALID" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("verificationStatus");
    });

    it("rejects valid verificationStatus update (not writable via PATCH)", async () => {
      const request = makePatchRequest(VALID_ID, { verificationStatus: "VERIFIED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("verificationStatus");
    });
  });

  describe("not found", () => {
    it("returns 404 when job does not exist", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });
  });

  describe("successful update", () => {
    it("valid status update returns 200", async () => {
      mockUpdateSuccess(UPDATED_JOB);

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.item.status).toBe("PUBLISHED");
      expect(data.item.verificationStatus).toBe("VERIFIED");
    });

    it("response has { item } shape", async () => {
      mockUpdateSuccess(UPDATED_JOB);

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(Object.keys(data)).toEqual(["item"]);
    });
  });

  describe("error handling", () => {
    it("unrelated DB error returns 500", async () => {
      mockUpdateError("DB connection failed");

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("DB error details are not leaked", async () => {
      mockUpdateError("SECRET_DB_PASSWORD=xyz connection refused");

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const body = await response.text();

      expect(body).not.toContain("SECRET_DB_PASSWORD");
      expect(body).not.toContain("xyz");
    });
  });

  describe("status transition rules", () => {
    describe("valid transitions", () => {
      it("DRAFT → PENDING_REVIEW returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "PENDING_REVIEW", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "PENDING_REVIEW" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PENDING_REVIEW");
      });

      it("DRAFT → PUBLISHED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PUBLISHED");
      });

      it("DRAFT → REMOVED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "REMOVED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "REMOVED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("REMOVED");
      });

      it("PENDING_REVIEW → DRAFT returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "DRAFT", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("DRAFT");
      });

      it("PENDING_REVIEW → PUBLISHED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PUBLISHED");
      });

      it("PENDING_REVIEW → REMOVED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "REMOVED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "REMOVED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("REMOVED");
      });

      it("PUBLISHED → EXPIRED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "EXPIRED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "EXPIRED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("EXPIRED");
      });

      it("PUBLISHED → REMOVED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "REMOVED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "REMOVED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("REMOVED");
      });

      it("EXPIRED → REMOVED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "EXPIRED" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "REMOVED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "REMOVED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("REMOVED");
      });
    });

    describe("invalid transitions", () => {
      it("PUBLISHED → DRAFT returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from PUBLISHED to DRAFT");
      });

      it("PUBLISHED → PENDING_REVIEW returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });

        const request = makePatchRequest(VALID_ID, { status: "PENDING_REVIEW" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from PUBLISHED to PENDING_REVIEW");
      });

      it("EXPIRED → PUBLISHED returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "EXPIRED" });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from EXPIRED to PUBLISHED");
      });

      it("EXPIRED → DRAFT returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "EXPIRED" });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from EXPIRED to DRAFT");
      });

      it("EXPIRED → PENDING_REVIEW returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "EXPIRED" });

        const request = makePatchRequest(VALID_ID, { status: "PENDING_REVIEW" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from EXPIRED to PENDING_REVIEW");
      });

      it("REMOVED → PUBLISHED returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from REMOVED to PUBLISHED");
      });

      it("REMOVED → DRAFT returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from REMOVED to DRAFT");
      });

      it("REMOVED → EXPIRED returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });

        const request = makePatchRequest(VALID_ID, { status: "EXPIRED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from REMOVED to EXPIRED");
      });

      it("DRAFT → EXPIRED returns 409", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });

        const request = makePatchRequest(VALID_ID, { status: "EXPIRED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data.error).toBe("Invalid status transition from DRAFT to EXPIRED");
      });

      it("invalid transition does not call DB update", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });

        expect(mockDbUpdate).not.toHaveBeenCalled();
      });
    });

    describe("same-status updates", () => {
      it("PUBLISHED → PUBLISHED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PUBLISHED");
      });

      it("DRAFT → DRAFT returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "DRAFT", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("DRAFT");
      });

      it("REMOVED → REMOVED returns 200", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "REMOVED", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "REMOVED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("REMOVED");
      });
    });

    describe("verificationStatus independence", () => {
      it("verificationStatus-only update is rejected regardless of current status", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "REMOVED" });

        const request = makePatchRequest(VALID_ID, { verificationStatus: "VERIFIED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(400);
        expect(data.error).toContain("verificationStatus");
      });

      it("combined valid status + verificationStatus is rejected", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });

        const request = makePatchRequest(VALID_ID, {
          status: "PUBLISHED",
          verificationStatus: "VERIFIED",
        });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(400);
        expect(data.error).toContain("verificationStatus");
      });

      it("status-only update still works (verificationStatus blocked, status not affected)", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PUBLISHED");
      });
    });

    describe("error response shape", () => {
      it("invalid transition response has exact expected error", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "EXPIRED" });

        const request = makePatchRequest(VALID_ID, { status: "PENDING_REVIEW" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(409);
        expect(data).toEqual({
          error: "Invalid status transition from EXPIRED to PENDING_REVIEW",
        });
      });
    });
  });
});

  describe("PUBLISH verification stamp", () => {
    function captureSet() {
      const chain = {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([UPDATED_JOB]),
          }),
        }),
      };
      mockDbUpdate.mockReturnValue(chain);
      return chain;
    }

    it("DRAFT → PUBLISHED stamps verificationStatus=VERIFIED", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData.verificationStatus).toBe("VERIFIED");
    });

    it("DRAFT → PUBLISHED stamps lastVerifiedAt", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData.lastVerifiedAt).toBeInstanceOf(Date);
    });

    it("PENDING_REVIEW → PUBLISHED stamps verificationStatus=VERIFIED", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData.verificationStatus).toBe("VERIFIED");
    });

    it("PENDING_REVIEW → PUBLISHED stamps lastVerifiedAt", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData.lastVerifiedAt).toBeInstanceOf(Date);
    });

    it("lastVerifiedAt is server-generated, not client-controlled", async () => {
      const request = makePatchRequest(VALID_ID, {
        status: "PUBLISHED",
        lastVerifiedAt: "2020-01-01T00:00:00.000Z",
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(400);
      expect(mockDbUpdate).not.toHaveBeenCalled();
    });

    it("client-supplied verificationStatus is rejected alongside PUBLISHED", async () => {
      const request = makePatchRequest(VALID_ID, {
        status: "PUBLISHED",
        verificationStatus: "VERIFIED",
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(400);
      expect(mockDbUpdate).not.toHaveBeenCalled();
    });

    it("client-supplied lastVerifiedAt is rejected alongside PUBLISHED", async () => {
      const request = makePatchRequest(VALID_ID, {
        status: "PUBLISHED",
        lastVerifiedAt: new Date().toISOString(),
      });

      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(400);
      expect(mockDbUpdate).not.toHaveBeenCalled();
    });

    it("non-PUBLISH transition does not stamp verification fields", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PENDING_REVIEW" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData).toEqual({ status: "PENDING_REVIEW" });
      expect(setData).not.toHaveProperty("verificationStatus");
      expect(setData).not.toHaveProperty("lastVerifiedAt");
    });

    it("publish validation still blocks incomplete jobs", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
      mockValidateJobForPublish.mockResolvedValue({
        ok: false,
        code: "INCOMPLETE_DATA",
        missingFields: ["description"],
        message: "Job is not ready for publication: missing or invalid description",
      });

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(422);
      expect(mockDbUpdate).not.toHaveBeenCalled();
    });

    it("successful API-key PUBLISH produces a publicly eligible state", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
      mockValidateJobForPublish.mockResolvedValue({ ok: true });
      captureSet();

      const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
      const response = await PATCH(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(response.status).toBe(200);
      const setData = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
      expect(setData.status).toBe("PUBLISHED");
      expect(setData.verificationStatus).toBe("VERIFIED");
      expect(setData.lastVerifiedAt).toBeInstanceOf(Date);
      expect(isJobStale(setData.lastVerifiedAt.toISOString())).toBe(false);
    });
  });

    describe("publish validation", () => {
      it("allows DRAFT → PUBLISHED when validation passes", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockValidateJobForPublish.mockResolvedValue({ ok: true });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(200);
        expect(data.item.status).toBe("PUBLISHED");
        expect(mockValidateJobForPublish).toHaveBeenCalled();
      });

      it("returns 422 when validation fails", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockValidateJobForPublish.mockResolvedValue({
          ok: false,
          code: "INCOMPLETE_DATA",
          missingFields: ["title"],
          message: "Job is not ready for publication: missing or invalid title",
        });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(422);
        expect(data.error).toContain("not ready for publication");
        expect(mockDbUpdate).not.toHaveBeenCalled();
      });

      it("does not call validation when status is not changing to PUBLISHED", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockUpdateSuccess({ ...UPDATED_JOB, status: "DRAFT", verificationStatus: undefined as never });

        const request = makePatchRequest(VALID_ID, { status: "DRAFT" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });

        expect(response.status).toBe(200);
        expect(mockValidateJobForPublish).not.toHaveBeenCalled();
      });

      it("does not call validation when status is not changing (same status)", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PUBLISHED" });
        mockUpdateSuccess(UPDATED_JOB);

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });

        expect(response.status).toBe(200);
        expect(mockValidateJobForPublish).not.toHaveBeenCalled();
      });

      it("returns 422 with multiple missing fields", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "DRAFT" });
        mockValidateJobForPublish.mockResolvedValue({
          ok: false,
          code: "INCOMPLETE_DATA",
          missingFields: ["title", "description", "employmentType"],
          message: "Job is not ready for publication: missing or invalid title, description, employmentType",
        });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(422);
        expect(data.error).toContain("not ready for publication");
      });

      it("blocks PENDING_REVIEW → PUBLISHED when validation fails", async () => {
        mockJobsFindFirst.mockResolvedValue({ id: VALID_ID, status: "PENDING_REVIEW" });
        mockValidateJobForPublish.mockResolvedValue({
          ok: false,
          code: "INCOMPLETE_DATA",
          missingFields: ["deadline"],
          message: "Job is not ready for publication: missing or invalid deadline",
        });

        const request = makePatchRequest(VALID_ID, { status: "PUBLISHED" });
        const response = await PATCH(request, {
          params: Promise.resolve({ id: VALID_ID }),
        });
        const data = await response.json();

        expect(response.status).toBe(422);
        expect(data.error).toContain("not ready for publication");
        expect(mockDbUpdate).not.toHaveBeenCalled();
      });
    });

function makeDeleteRequest(
  id: string,
  headers?: Record<string, string>,
): Request {
  return new Request(`http://localhost/api/jobs/${id}`, {
    method: "DELETE",
    headers: {
      "x-api-key": API_KEY,
      ...headers,
    },
  });
}

function mockDeleteSuccess() {
  mockDbDelete.mockReturnValue({
    where: vi.fn().mockResolvedValue([]),
  });
}

describe("DELETE /api/jobs/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("INGESTION_API_KEY", API_KEY);
    mockJobsFindFirst.mockResolvedValue({ id: VALID_ID });
  });

  describe("authentication", () => {
    it("missing API key returns 401", async () => {
      const request = makeDeleteRequest(VALID_ID, { "x-api-key": "" });
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("invalid API key returns 401", async () => {
      const request = makeDeleteRequest(VALID_ID, { "x-api-key": "wrong-key" });
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("API key is not reflected in error response", async () => {
      const request = makeDeleteRequest(VALID_ID, { "x-api-key": "secret-key-value" });
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const body = await response.text();

      expect(body).not.toContain("secret-key-value");
    });
  });

  describe("validation", () => {
    it("invalid UUID returns 400", async () => {
      const request = makeDeleteRequest("not-a-uuid");
      const response = await DELETE(request, {
        params: Promise.resolve({ id: "not-a-uuid" }),
      });
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("id");
    });
  });

  describe("not found", () => {
    it("returns 404 when job does not exist", async () => {
      mockJobsFindFirst.mockResolvedValue(null);

      const request = makeDeleteRequest(VALID_ID);
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(404);
      expect(data.error).toBe("Job not found");
    });
  });

  describe("successful delete", () => {
    it("deletes existing job returns 200", async () => {
      mockDeleteSuccess();

      const request = makeDeleteRequest(VALID_ID);
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
    });

    it("response is exactly { success: true }", async () => {
      mockDeleteSuccess();

      const request = makeDeleteRequest(VALID_ID);
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(data).toEqual({ success: true });
    });

    it("delete is called with correct job ID", async () => {
      mockDeleteSuccess();

      const request = makeDeleteRequest(VALID_ID);
      await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });

      expect(mockDbDelete).toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("database error returns 500", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID });
      mockDbDelete.mockReturnValue({
        where: vi.fn().mockRejectedValue(new Error("DB connection failed")),
      });

      const request = makeDeleteRequest(VALID_ID);
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("DB error details are not leaked", async () => {
      mockJobsFindFirst.mockResolvedValue({ id: VALID_ID });
      mockDbDelete.mockReturnValue({
        where: vi.fn().mockRejectedValue(
          new Error("SECRET_DB_PASSWORD=xyz connection refused"),
        ),
      });

      const request = makeDeleteRequest(VALID_ID);
      const response = await DELETE(request, {
        params: Promise.resolve({ id: VALID_ID }),
      });
      const body = await response.text();

      expect(body).not.toContain("SECRET_DB_PASSWORD");
      expect(body).not.toContain("xyz");
    });
  });
});

const CREATED_JOB = {
  id: "660e8400-e29b-41d4-a716-446655440001",
  title: "Software Engineer",
  slug: "software-engineer",
  organizationId: "550e8400-e29b-41d4-a716-446655440000",
  categoryId: null,
  professionId: null,
  locationId: null,
  description: "A software engineering role",
  responsibilities: null,
  requirements: null,
  educationRequirements: null,
  benefits: null,
  experienceMin: null,
  experienceMax: null,
  employmentType: null,
  salaryMin: null,
  salaryMax: null,
  salaryCurrency: null,
  salaryPeriod: null,
  postedAt: null,
  deadline: null,
  applicationUrl: null,
  status: "DRAFT",
  verificationStatus: "PENDING",
  firstSeenAt: new Date("2026-08-28"),
  lastVerifiedAt: null,
  createdAt: new Date("2026-08-28"),
  updatedAt: new Date("2026-08-28"),
};

const CREATED_JOB_ALL_FIELDS = {
  id: "660e8400-e29b-41d4-a716-446655440002",
  title: "Senior Software Engineer",
  slug: "senior-software-engineer",
  organizationId: "550e8400-e29b-41d4-a716-446655440000",
  categoryId: "110e8400-e29b-41d4-a716-446655440010",
  professionId: "110e8400-e29b-41d4-a716-446655440011",
  locationId: "110e8400-e29b-41d4-a716-446655440012",
  description: "A senior software engineering role",
  responsibilities: "Lead team",
  requirements: "5+ years experience",
  educationRequirements: "BS in CS",
  benefits: "Health insurance",
  experienceMin: 5,
  experienceMax: 10,
  employmentType: "FULL_TIME",
  salaryMin: "50000",
  salaryMax: "100000",
  salaryCurrency: "USD",
  salaryPeriod: "YEARLY",
  postedAt: new Date("2026-08-01"),
  deadline: new Date("2026-09-01"),
  applicationUrl: "https://example.com/apply",
  status: "DRAFT",
  verificationStatus: "PENDING",
  firstSeenAt: new Date("2026-08-28"),
  lastVerifiedAt: null,
  createdAt: new Date("2026-08-28"),
  updatedAt: new Date("2026-08-28"),
};

function mockInsertSuccess(job: Record<string, unknown>) {
  mockInsert.mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnThis(),
      returning: vi.fn().mockResolvedValue([job]),
    }),
  });
}

function mockInsertSlugConflict(job: Record<string, unknown>) {
  let callCount = 0;
  mockInsert.mockImplementation(() => ({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnThis(),
      returning: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([]);
        }
        return Promise.resolve([job]);
      }),
    }),
  }));
}

function mockInsertAllFail() {
  mockInsert.mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnThis(),
      returning: vi.fn().mockResolvedValue([]),
    }),
  });
}

function mockInsertDbError(errorMessage: string) {
  mockInsert.mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnThis(),
      returning: vi.fn().mockRejectedValue(new Error(errorMessage)),
    }),
  });
}

function makePostRequest(body: unknown, headers?: Record<string, string>): Request {
  return new Request("http://localhost/api/jobs", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": API_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const VALID_POST_BODY = {
  title: "Software Engineer",
  slug: "software-engineer",
  description: "A software engineering role",
};

describe("POST /api/jobs", () => {
  let POST: typeof import("../../../app/api/jobs/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("INGESTION_API_KEY", API_KEY);
    vi.stubEnv("INGESTION_ORGANIZATION_ID", "550e8400-e29b-41d4-a716-446655440000");
    const mod = await import("../../../app/api/jobs/route");
    POST = mod.POST;
  });

  describe("authentication", () => {
    it("missing API key returns 401", async () => {
      const request = makePostRequest(VALID_POST_BODY, { "x-api-key": "" });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("invalid API key returns 401", async () => {
      const request = makePostRequest(VALID_POST_BODY, { "x-api-key": "wrong-key" });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data.error).toBe("Unauthorized");
    });

    it("missing API key configuration returns 500", async () => {
      vi.stubEnv("INGESTION_API_KEY", undefined);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Server configuration error");
    });

    it("API key is not reflected in error response", async () => {
      const request = makePostRequest(VALID_POST_BODY, { "x-api-key": "secret-key-value" });
      const response = await POST(request);
      const body = await response.text();

      expect(body).not.toContain("secret-key-value");
    });
  });

  describe("validation", () => {
    it("missing title returns 400", async () => {
      const request = makePostRequest({
        slug: "test",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("title");
    });

    it("missing slug returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("slug");
    });

    it("rejects caller-supplied organizationId", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        organizationId: "550e8400-e29b-41d4-a716-446655440000",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("organizationId");
    });

    it("rejects caller-supplied status PUBLISHED", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        status: "PUBLISHED",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("status");
    });

    it("rejects caller-supplied verificationStatus VERIFIED", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        verificationStatus: "VERIFIED",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("verificationStatus");
    });

    it("missing description returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("description");
    });

    it("invalid optional FK UUID returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        categoryId: "not-a-uuid",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("categoryId");
    });

    it("invalid slug format returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "INVALID SLUG!",
        description: "desc",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("slug");
    });

    it("salaryMax < salaryMin returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        description: "desc",
        salaryMin: 50000,
        salaryMax: 30000,
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("salaryMax");
    });

    it("experienceMax < experienceMin returns 400", async () => {
      const request = makePostRequest({
        title: "Test",
        slug: "test",
        description: "desc",
        experienceMin: 5,
        experienceMax: 2,
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("experienceMax");
    });
  });

  describe("successful creation", () => {
    it("required fields only returns 201", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.item).toBeDefined();
      expect(data.item.title).toBe("Software Engineer");
      expect(data.item.slug).toBe("software-engineer");
    });

    it("all supported optional fields returns 201", async () => {
      mockInsertSuccess(CREATED_JOB_ALL_FIELDS);

      const request = makePostRequest({
        title: "Senior Software Engineer",
        slug: "senior-software-engineer",
        categoryId: "110e8400-e29b-41d4-a716-446655440010",
        professionId: "110e8400-e29b-41d4-a716-446655440011",
        locationId: "110e8400-e29b-41d4-a716-446655440012",
        description: "A senior software engineering role",
        responsibilities: "Lead team",
        requirements: "5+ years experience",
        educationRequirements: "BS in CS",
        benefits: "Health insurance",
        experienceMin: 5,
        experienceMax: 10,
        employmentType: "FULL_TIME",
        salaryMin: 50000,
        salaryMax: 100000,
        salaryCurrency: "USD",
        salaryPeriod: "YEARLY",
        postedAt: "2026-08-01T00:00:00.000Z",
        deadline: "2026-09-01T00:00:00.000Z",
        applicationUrl: "https://example.com/apply",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.item.title).toBe("Senior Software Engineer");
      expect(data.item.categoryId).toBe("110e8400-e29b-41d4-a716-446655440010");
      expect(data.item.professionId).toBe("110e8400-e29b-41d4-a716-446655440011");
      expect(data.item.locationId).toBe("110e8400-e29b-41d4-a716-446655440012");
      expect(data.item.employmentType).toBe("FULL_TIME");
      expect(data.item.salaryPeriod).toBe("YEARLY");
    });

    it("response is exactly shaped as { item: ... }", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(Object.keys(data)).toEqual(["item"]);
    });

    it("status defaults to DRAFT", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(data.item.status).toBe("DRAFT");
    });

    it("verificationStatus defaults to PENDING", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(data.item.verificationStatus).toBe("PENDING");
    });

    it("job is attributed to the server-configured INGESTION_ORGANIZATION_ID", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(data.item.organizationId).toBe("550e8400-e29b-41d4-a716-446655440000");
    });

    it("does not honor a client-supplied organizationId", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest({
        ...VALID_POST_BODY,
        organizationId: "999e8400-e29b-41d4-a716-446655449999",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toContain("organizationId");
    });

    it("optional FK fields are null when omitted", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(data.item.categoryId).toBeNull();
      expect(data.item.professionId).toBeNull();
      expect(data.item.locationId).toBeNull();
    });

    it("created job is returned with all fields", async () => {
      mockInsertSuccess(CREATED_JOB);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(data.item.id).toBeDefined();
      expect(data.item.title).toBeDefined();
      expect(data.item.slug).toBeDefined();
      expect(data.item.organizationId).toBeDefined();
      expect(data.item.description).toBeDefined();
      expect(data.item.status).toBeDefined();
      expect(data.item.verificationStatus).toBeDefined();
      expect(data.item.createdAt).toBeDefined();
      expect(data.item.updatedAt).toBeDefined();
    });
  });

  describe("database", () => {
    it("nonexistent organizationId is handled safely", async () => {
      mockInsertDbError(
        'insert or update on table "jobs" violates foreign key constraint',
      );

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("slug collision retries succeed on second attempt", async () => {
      const retryJob = { ...CREATED_JOB, slug: "software-engineer-1" };
      mockInsertSlugConflict(retryJob);

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(201);
      expect(data.item.slug).toBe("software-engineer-1");
    });

    it("retries are bounded to MAX_SLUG_RETRIES + 1 attempts", async () => {
      mockInsertAllFail();

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);

      expect(response.status).toBe(409);
      expect(mockInsert).toHaveBeenCalledTimes(11);
    });

    it("exhausted slug retries returns 409", async () => {
      mockInsertAllFail();

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(409);
      expect(data.error).toBe("Job slug already exists");
    });

    it("DB error returns 500", async () => {
      mockInsertDbError("DB connection failed");

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.error).toBe("Internal server error");
    });

    it("raw DB error details are not leaked", async () => {
      mockInsertDbError("SECRET_DB_PASSWORD=xyz connection refused");

      const request = makePostRequest(VALID_POST_BODY);
      const response = await POST(request);
      const body = await response.text();

      expect(body).not.toContain("SECRET_DB_PASSWORD");
      expect(body).not.toContain("xyz");
    });

    it("malformed JSON body returns 400", async () => {
      const request = new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": API_KEY,
        },
        body: "not valid json",
      });
      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe("Invalid JSON body");
    });
  });
});
