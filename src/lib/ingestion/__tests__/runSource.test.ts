import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  mockFindFirst: vi.fn(),
  mockGetDb: vi.fn(),
  mockIngestJobs: vi.fn(),
  mockRecordSuccess: vi.fn(),
  mockRecordFailed: vi.fn(),
  mockIsDue: vi.fn(),
  mockGetAdapter: vi.fn(),
  mockAutoPublish: vi.fn(),
  mockAutoDeactivate: vi.fn(),
  mockSelectEligibleDueSources: vi.fn(),
  mockGetSelectionLimit: vi.fn(),
  mockIsSourceDueAt: vi.fn(),
}));

vi.mock("@/db/runtime", () => ({
  getDb: (...args: unknown[]) => mocks.mockGetDb(...args),
}));

vi.mock("@/lib/ingestion/batch", () => ({
  ingestJobs: (...args: unknown[]) => mocks.mockIngestJobs(...args),
}));

vi.mock("@/lib/sources/health", () => ({
  recordSuccessfulCheck: (...args: unknown[]) =>
    mocks.mockRecordSuccess(...args),
  recordFailedCheck: (...args: unknown[]) => mocks.mockRecordFailed(...args),
  isSourceDueForCheck: (...args: unknown[]) => mocks.mockIsDue(...args),
  autoDeactivateIfUnhealthy: (...args: unknown[]) =>
    mocks.mockAutoDeactivate(...args),
}));

vi.mock("@/lib/sources/adapters", () => ({
  getAdapterForSource: (...args: unknown[]) => mocks.mockGetAdapter(...args),
  getAdapterForSourceRecord: (...args: unknown[]) =>
    mocks.mockGetAdapter(...args),
  SUPPORTED_ADAPTER_SOURCE_TYPES: ["API", "FEED"],
  SWEEP_SOURCE_TYPES: ["API", "FEED", "WEBSITE", "FACEBOOK"],
}));

vi.mock("@/lib/ingestion/autoPublish", () => ({
  autoPublishIngestedJob: (...args: unknown[]) =>
    mocks.mockAutoPublish(...args),
}));

vi.mock("@/lib/ingestion/selection", () => ({
  selectEligibleDueSources: (...args: unknown[]) =>
    mocks.mockSelectEligibleDueSources(...args),
  getSelectionLimit: (...args: unknown[]) => mocks.mockGetSelectionLimit(...args),
  isSourceDueAt: (...args: unknown[]) => mocks.mockIsSourceDueAt(...args),
  DEFAULT_CLOUDFLARE_SELECTION_LIMIT: 2,
  DEFAULT_NODE_SELECTION_LIMIT: 100,
}));

import {
  runSourceIngestion,
  runSourcesIngestion,
} from "../runSource";

const SOURCE_ID = "11111111-1111-4111-8111-111111111111";

function sourceRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: SOURCE_ID,
    name: "Example Feed",
    sourceType: "FEED",
    isActive: true,
    ...overrides,
  };
}

function successAdapter(jobs: unknown[] = []) {
  return {
    fetchJobs: vi.fn().mockResolvedValue({ success: true, jobs }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mockGetDb.mockResolvedValue({
    query: {
      sources: {
        findFirst: (...args: unknown[]) => mocks.mockFindFirst(...args),
      },
    },
  });
  mocks.mockSelectEligibleDueSources.mockResolvedValue([]);
  mocks.mockGetSelectionLimit.mockReturnValue(100);
  mocks.mockIsSourceDueAt.mockReturnValue(true);
  mocks.mockFindFirst.mockResolvedValue(sourceRow());
  mocks.mockIsDue.mockResolvedValue(true);
  mocks.mockGetAdapter.mockReturnValue(successAdapter());
  mocks.mockRecordSuccess.mockResolvedValue({});
  mocks.mockRecordFailed.mockResolvedValue({});
  mocks.mockAutoDeactivate.mockResolvedValue(false);
  mocks.mockAutoPublish.mockResolvedValue({ published: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("runSourceIngestion", () => {
  it("uses the async database runtime (no synchronous db facade)", async () => {
    const result = await runSourceIngestion(SOURCE_ID);

    expect(mocks.mockGetDb).toHaveBeenCalledTimes(1);
    expect(mocks.mockFindFirst).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("SUCCEEDED");
  });

  it("returns FAILED when the source does not exist", async () => {
    mocks.mockFindFirst.mockResolvedValue(undefined);
    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("FAILED");
    expect(result.reason).toBe("Source not found");
    expect(mocks.mockRecordFailed).not.toHaveBeenCalled();
  });

  it("skips Facebook sources while the feature flag is disabled", async () => {
    vi.stubEnv("ENABLE_FACEBOOK_INGESTION", "false");
    mocks.mockFindFirst.mockResolvedValue(
      sourceRow({ sourceType: "FACEBOOK" }),
    );

    const result = await runSourceIngestion(SOURCE_ID);

    expect(result.status).toBe("SKIPPED");
    expect(result.reason).toBe("Facebook ingestion is disabled");
    expect(mocks.mockGetAdapter).not.toHaveBeenCalled();
  });

  it("allows Facebook sources to reach the adapter when enabled", async () => {
    vi.stubEnv("ENABLE_FACEBOOK_INGESTION", "true");
    mocks.mockFindFirst.mockResolvedValue(
      sourceRow({ sourceType: "FACEBOOK" }),
    );

    const result = await runSourceIngestion(SOURCE_ID);

    expect(result.status).toBe("SUCCEEDED");
    expect(mocks.mockGetAdapter).toHaveBeenCalled();
  });

  it("returns SKIPPED for an inactive source", async () => {
    mocks.mockFindFirst.mockResolvedValue(sourceRow({ isActive: false }));
    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("SKIPPED");
    expect(result.reason).toBe("Source is inactive");
    expect(mocks.mockGetAdapter).not.toHaveBeenCalled();
  });

  it("returns SKIPPED for an unsupported source type without fetching", async () => {
    mocks.mockFindFirst.mockResolvedValue(sourceRow({ sourceType: "WEBSITE" }));
    mocks.mockGetAdapter.mockReturnValue(null);
    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("SKIPPED");
    expect(result.reason).toBe("Unsupported source type: WEBSITE");
    expect(mocks.mockRecordSuccess).not.toHaveBeenCalled();
    expect(mocks.mockRecordFailed).not.toHaveBeenCalled();
  });

  it("records a failed check and returns FAILED when the adapter reports failure", async () => {
    const adapter = successAdapter();
    adapter.fetchJobs.mockResolvedValue({ success: false, error: "HTTP 503" });
    mocks.mockGetAdapter.mockReturnValue(adapter);

    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("FAILED");
    expect(result.reason).toBe("HTTP 503");
    expect(mocks.mockRecordFailed).toHaveBeenCalledWith(SOURCE_ID, "HTTP 503");
    expect(mocks.mockRecordSuccess).not.toHaveBeenCalled();
  });

  it("calls autoDeactivateIfUnhealthy after a failed check", async () => {
    const adapter = successAdapter();
    adapter.fetchJobs.mockResolvedValue({ success: false, error: "HTTP 503" });
    mocks.mockGetAdapter.mockReturnValue(adapter);
    mocks.mockAutoDeactivate.mockResolvedValue(true);

    await runSourceIngestion(SOURCE_ID);
    expect(mocks.mockAutoDeactivate).toHaveBeenCalledWith(SOURCE_ID);
  });

  it("records a successful check and returns SUCCEEDED for an empty feed", async () => {
    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("SUCCEEDED");
    expect(result.reason).toBeNull();
    expect(result.total).toBe(0);
    expect(mocks.mockRecordSuccess).toHaveBeenCalledWith(SOURCE_ID);
    expect(mocks.mockIngestJobs).not.toHaveBeenCalled();
  });

  it("feeds fetched jobs into the batch pipeline and maps the summary", async () => {
    const jobs = [{ title: "A", description: "D", organizationName: "O" }];
    mocks.mockGetAdapter.mockReturnValue(successAdapter(jobs));
    mocks.mockIngestJobs.mockResolvedValue({
      items: [],
      summary: {
        total: 1,
        created: 1,
        updated: 0,
        duplicate: 0,
        linked: 0,
        possibleDuplicate: 0,
        failed: 0,
      },
    });

    const result = await runSourceIngestion(SOURCE_ID);
    expect(mocks.mockIngestJobs).toHaveBeenCalledWith({
      sourceId: SOURCE_ID,
      jobs,
    });
    expect(result.status).toBe("SUCCEEDED");
    expect(result.total).toBe(1);
    expect(result.created).toBe(1);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("auto-publishes only newly created jobs", async () => {
    mocks.mockGetAdapter.mockReturnValue(
      successAdapter([
        { title: "A", description: "D", organizationName: "O" },
        { title: "B", description: "D", organizationName: "O" },
      ]),
    );
    mocks.mockIngestJobs.mockResolvedValue({
      items: [
        { outcome: "CREATED", jobId: "job-1" },
        { outcome: "UPDATED", jobId: "job-2" },
      ],
      summary: {
        total: 2,
        created: 1,
        updated: 1,
        duplicate: 0,
        linked: 0,
        possibleDuplicate: 0,
        failed: 0,
      },
    });
    mocks.mockAutoPublish.mockResolvedValue({ published: true });

    const result = await runSourceIngestion(SOURCE_ID);

    expect(mocks.mockAutoPublish).toHaveBeenCalledTimes(1);
    expect(mocks.mockAutoPublish).toHaveBeenCalledWith("job-1", SOURCE_ID);
    expect(result.status).toBe("SUCCEEDED");
  });

  it("keeps ingestion successful when auto-publish throws", async () => {
    mocks.mockGetAdapter.mockReturnValue(
      successAdapter([{ title: "A", description: "D", organizationName: "O" }]),
    );
    mocks.mockIngestJobs.mockResolvedValue({
      items: [{ outcome: "CREATED", jobId: "job-1" }],
      summary: {
        total: 1,
        created: 1,
        updated: 0,
        duplicate: 0,
        linked: 0,
        possibleDuplicate: 0,
        failed: 0,
      },
    });
    mocks.mockAutoPublish.mockRejectedValue(new Error("telegram down"));

    const result = await runSourceIngestion(SOURCE_ID);

    expect(result.status).toBe("SUCCEEDED");
    expect(result.created).toBe(1);
  });

  it("records a failed check when the adapter throws", async () => {
    const adapter = successAdapter();
    adapter.fetchJobs.mockRejectedValue(new Error("Network unreachable"));
    mocks.mockGetAdapter.mockReturnValue(adapter);

    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("FAILED");
    expect(result.reason).toBe("Network unreachable");
    expect(mocks.mockRecordFailed).toHaveBeenCalledWith(
      SOURCE_ID,
      "Network unreachable",
    );
  });

  it("records a failed check when the batch pipeline throws", async () => {
    mocks.mockGetAdapter.mockReturnValue(
      successAdapter([{ title: "A", description: "D", organizationName: "O" }]),
    );
    mocks.mockIngestJobs.mockRejectedValue(new Error("DB down"));

    const result = await runSourceIngestion(SOURCE_ID);
    expect(result.status).toBe("FAILED");
    expect(result.reason).toBe("DB down");
    expect(mocks.mockRecordFailed).toHaveBeenCalledWith(SOURCE_ID, "DB down");
  });

  it("never publishes: imported jobs stay DRAFT/PENDING via the pipeline", async () => {
    // The batch ingestion is responsible for the DRAFT/PENDING lifecycle;
    // runSourceIngestion must simply forward listings unchanged.
    const jobs = [{ title: "A", description: "D", organizationName: "O" }];
    mocks.mockGetAdapter.mockReturnValue(successAdapter(jobs));
    mocks.mockIngestJobs.mockResolvedValue({
      items: [],
      summary: {
        total: 1,
        created: 0,
        updated: 1,
        duplicate: 0,
        linked: 0,
        possibleDuplicate: 0,
        failed: 0,
      },
    });
    const result = await runSourceIngestion(SOURCE_ID);
    expect(mocks.mockIngestJobs).toHaveBeenCalledWith({
      sourceId: SOURCE_ID,
      jobs,
    });
    expect(result.status).toBe("SUCCEEDED");
    expect(result.updated).toBe(1);
  });
});

describe("runSourcesIngestion", () => {
  it("returns zeros when no active sources exist", async () => {
    mocks.mockSelectEligibleDueSources.mockResolvedValue([]);
    const result = await runSourcesIngestion();
    expect(result).toEqual({
      checked: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      jobsReceived: 0,
      jobsCreated: 0,
      jobsUpdated: 0,
      duplicates: 0,
      failedRecords: 0,
      autoDeactivatedSources: 0,
    });
  });

  it("silently skips sources that are not due", async () => {
    mocks.mockSelectEligibleDueSources.mockResolvedValue([
      {
        id: SOURCE_ID,
        baseUrl: "https://feed.example.com/jobs.json",
        lastSuccessfulCheck: new Date(),
        checkFrequencyMinutes: 60,
      },
    ]);
    mocks.mockIsDue.mockResolvedValue(false);
    const result = await runSourcesIngestion();
    expect(result).toEqual({
      checked: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      jobsReceived: 0,
      jobsCreated: 0,
      jobsUpdated: 0,
      duplicates: 0,
      failedRecords: 0,
      autoDeactivatedSources: 0,
    });
  });

  it("counts due sources without a baseUrl as skipped", async () => {
    mocks.mockSelectEligibleDueSources.mockResolvedValue([
      {
        id: SOURCE_ID,
        baseUrl: null,
        lastSuccessfulCheck: null,
        checkFrequencyMinutes: 60,
      },
    ]);
    const result = await runSourcesIngestion();
    expect(result).toEqual({
      checked: 0,
      succeeded: 0,
      failed: 0,
      skipped: 1,
      jobsReceived: 0,
      jobsCreated: 0,
      jobsUpdated: 0,
      duplicates: 0,
      failedRecords: 0,
      autoDeactivatedSources: 0,
    });
  });

  it("runs due sources and counts the outcomes", async () => {
    mocks.mockSelectEligibleDueSources.mockResolvedValue([
      { id: SOURCE_ID, baseUrl: "https://feed.example.com/jobs.json" },
    ]);
    const result = await runSourcesIngestion();
    expect(result.checked).toBe(1);
    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("detects Cloudflare from the Worker navigator user agent", async () => {
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    mocks.mockGetSelectionLimit.mockReturnValue(2);
    mocks.mockSelectEligibleDueSources.mockResolvedValue([]);

    await runSourcesIngestion();

    expect(mocks.mockGetSelectionLimit).toHaveBeenCalledWith("cloudflare");
    expect(mocks.mockSelectEligibleDueSources).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 2, now: expect.any(Date) }),
    );
  });

  it("falls back to Node when navigator is missing", async () => {
    vi.stubGlobal("navigator", undefined);
    mocks.mockGetSelectionLimit.mockReturnValue(100);
    mocks.mockSelectEligibleDueSources.mockResolvedValue([]);

    await runSourcesIngestion();

    expect(mocks.mockGetSelectionLimit).toHaveBeenCalledWith("node");
  });

  it("falls back to Node when no runtime marker or Worker signal exists", async () => {
    vi.stubGlobal("navigator", undefined);
    vi.stubEnv("INGESTION_RUNTIME", "");
    mocks.mockGetSelectionLimit.mockReturnValue(100);
    mocks.mockSelectEligibleDueSources.mockResolvedValue([
      { id: SOURCE_ID, baseUrl: "https://feed.example.com/jobs.json" },
    ]);

    await runSourcesIngestion();

    expect(mocks.mockGetSelectionLimit).toHaveBeenCalledWith("node");
    const options = mocks.mockSelectEligibleDueSources.mock.calls[0][0] as {
      limit: number;
      now: Date;
    };
    expect(options.limit).toBe(100);
    expect(mocks.mockIsSourceDueAt).toHaveBeenCalledWith(
      expect.objectContaining({ id: SOURCE_ID }),
      options.now,
    );
    expect(mocks.mockIsDue).toHaveBeenCalledWith(SOURCE_ID, options.now);
  });

  it("uses the explicit Cloudflare runtime marker when navigator is missing", async () => {
    vi.stubGlobal("navigator", undefined);
    vi.stubEnv("INGESTION_RUNTIME", "cloudflare");
    mocks.mockGetSelectionLimit.mockReturnValue(2);
    mocks.mockSelectEligibleDueSources.mockResolvedValue([]);

    await runSourcesIngestion();

    expect(mocks.mockGetSelectionLimit).toHaveBeenCalledWith("cloudflare");
    expect(mocks.mockSelectEligibleDueSources).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 2, now: expect.any(Date) }),
    );
  });

  it("lets an explicit Node marker override a Worker navigator signal", async () => {
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubEnv("INGESTION_RUNTIME", "node");
    mocks.mockGetSelectionLimit.mockReturnValue(100);
    mocks.mockSelectEligibleDueSources.mockResolvedValue([]);

    await runSourcesIngestion();

    expect(mocks.mockGetSelectionLimit).toHaveBeenCalledWith("node");
  });

  it("isolates a failing source without stopping the others", async () => {
    mocks.mockSelectEligibleDueSources.mockResolvedValue([
      { id: "failing-source", baseUrl: "https://a.example.com/jobs.json" },
      { id: "ok-source", baseUrl: "https://b.example.com/jobs.json" },
    ]);
    mocks.mockGetAdapter.mockImplementation(() => {
      const adapter = successAdapter();
      adapter.fetchJobs.mockImplementation((sid: string) =>
        sid === "failing-source"
          ? { success: false, error: "boom" }
          : { success: true, jobs: [] },
      );
      return adapter;
    });

    const result = await runSourcesIngestion();
    expect(result.checked).toBe(2);
    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(0);
  });
});