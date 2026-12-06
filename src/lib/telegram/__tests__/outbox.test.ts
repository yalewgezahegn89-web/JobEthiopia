import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const mocks = vi.hoisted(() => ({
  mockTransaction: vi.fn(),
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
  mockDbSelect: vi.fn(),
  mockDbUpdate: vi.fn(),
  mockGetConfig: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    transaction: (...args: unknown[]) => mocks.mockTransaction(...args),
    select: (...args: unknown[]) => mocks.mockDbSelect(...args),
    update: (...args: unknown[]) => mocks.mockDbUpdate(...args),
  },
}));

vi.mock("@/lib/auth/audit", () => ({
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/observability/logger", () => ({
  logWarn: vi.fn(),
  logInfo: vi.fn(),
}));

vi.mock("../config", () => ({
  getTelegramBotConfig: (...args: unknown[]) => mocks.mockGetConfig(...args),
}));

vi.mock("../client", () => ({
  sendTelegramMessage: vi.fn(),
  sendTelegramPhoto: vi.fn(),
}));

vi.mock("../templates", () => ({
  buildTelegramPublicationText: vi.fn(),
  renderTelegramMessage: vi.fn(),
  telegramBannerUrl: vi.fn(),
}));

import { sendTelegramPhoto } from "../client";
import {
  buildTelegramPublicationText,
  renderTelegramMessage,
  telegramBannerUrl,
} from "../templates";
import {
  isStaleSending,
  processTelegramOutbox,
  reclaimStaleSendingPublications,
  TELEGRAM_SENDING_LEASE_MS,
} from "../outbox";

interface StaleRow {
  id: string;
  jobId: string;
  attempts: number;
  maxAttempts: number;
}

const NOW = new Date("2026-11-09T12:00:00.000Z");
const CONFIG = {
  botToken: "123:secret-token",
  channelId: "@jobs",
  apiBaseUrl: "https://api.telegram.org",
};
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const JOB_URL = `https://jobethiopia.et/jobs/${JOB_ID}`;
const BANNER_URL =
  "https://jobethiopia.et/telegram/jobethiopia-telegram-banner.png";

function setupReclaim(rows: StaleRow[]) {
  const forFn = vi.fn().mockResolvedValue(rows);
  const limitFn = vi.fn().mockReturnValue({ for: forFn });
  const orderByFn = vi.fn().mockReturnValue({ limit: limitFn });
  const whereSelectFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
  const fromFn = vi.fn().mockReturnValue({ where: whereSelectFn });
  mocks.mockSelect.mockReturnValue({ from: fromFn });

  const updates: Array<Record<string, unknown>> = [];
  const whereUpdateFn = vi.fn().mockResolvedValue(undefined);
  const setFn = vi.fn((values: Record<string, unknown>) => {
    updates.push(values);
    return { where: whereUpdateFn };
  });
  mocks.mockUpdate.mockReturnValue({ set: setFn });

  mocks.mockTransaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ select: mocks.mockSelect, update: mocks.mockUpdate }),
  );

  return { forFn, updates, whereSelectFn, setFn };
}

function setupDelivery({
  claimed = [
    {
      id: "pub-1",
      jobId: JOB_ID,
      channel: CONFIG.channelId,
      attempts: 0,
      maxAttempts: 5,
    },
  ],
  job = {
    id: JOB_ID,
    title: "First Officer",
    description: "Operate our fleet safely.",
    status: "PUBLISHED",
    employmentType: "FULL_TIME",
    deadline: new Date("2026-07-01T00:00:00.000Z"),
    applicantEligibility: "ETHIOPIAN_APPLICANTS_CONFIRMED",
    organizationName: "Ethiopian Airlines",
    locationName: "Addis Ababa",
    categoryName: "Aviation",
    experienceMin: 3,
    experienceMax: 5,
    educationRequirements: "Valid ATPL.",
    requirements: "1,500 flight hours.",
  },
} = {}) {
  const staleForFn = vi.fn().mockResolvedValue([]);
  const claimedForFn = vi.fn().mockResolvedValue(claimed);
  const limitFn = vi
    .fn()
    .mockReturnValueOnce({ for: staleForFn })
    .mockReturnValueOnce({ for: claimedForFn });
  const orderByFn = vi.fn().mockReturnValue({ limit: limitFn });
  const whereSelectFn = vi.fn().mockReturnValue({ orderBy: orderByFn });
  const fromFn = vi.fn().mockReturnValue({ where: whereSelectFn });
  mocks.mockSelect.mockReturnValue({ from: fromFn });

  const claimUpdates: Array<Record<string, unknown>> = [];
  const claimSetFn = vi.fn((values: Record<string, unknown>) => {
    claimUpdates.push(values);
    return { where: vi.fn().mockResolvedValue(undefined) };
  });
  mocks.mockUpdate.mockReturnValue({ set: claimSetFn });

  mocks.mockTransaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ select: mocks.mockSelect, update: mocks.mockUpdate }),
  );

  const jobWhereFn = vi.fn().mockReturnValue({
    limit: vi.fn().mockResolvedValue([job]),
  });
  const jobJoinFn = vi.fn().mockReturnValue({ where: jobWhereFn });
  const jobJoin2Fn = vi.fn().mockReturnValue({ leftJoin: jobJoinFn });
  const jobJoin1Fn = vi.fn().mockReturnValue({ leftJoin: jobJoin2Fn });
  mocks.mockDbSelect.mockReturnValue({
    from: vi.fn().mockReturnValue({ leftJoin: jobJoin1Fn }),
  });

  const deliveryUpdates: Array<Record<string, unknown>> = [];
  const deliverySetFn = vi.fn((values: Record<string, unknown>) => {
    deliveryUpdates.push(values);
    return { where: vi.fn().mockResolvedValue(undefined) };
  });
  mocks.mockDbUpdate.mockReturnValue({ set: deliverySetFn });

  return { claimUpdates, deliveryUpdates, deliverySetFn, whereSelectFn };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("isStaleSending", () => {
  it("does not treat a recently claimed row as stale", () => {
    const recent = new Date(NOW.getTime() - TELEGRAM_SENDING_LEASE_MS + 1);
    expect(isStaleSending(recent, NOW)).toBe(false);
  });

  it("treats a row at or beyond the lease as stale", () => {
    expect(
      isStaleSending(
        new Date(NOW.getTime() - TELEGRAM_SENDING_LEASE_MS),
        NOW,
      ),
    ).toBe(true);
    expect(
      isStaleSending(
        new Date(NOW.getTime() - TELEGRAM_SENDING_LEASE_MS - 60_000),
        NOW,
      ),
    ).toBe(true);
  });
});

describe("reclaimStaleSendingPublications", () => {
  it("requeues a stale row with an incremented attempt and sanitized reason", async () => {
    const { updates } = setupReclaim([
      { id: "pub-1", jobId: "job-1", attempts: 0, maxAttempts: 5 },
    ]);

    const recovered = await reclaimStaleSendingPublications(NOW);

    expect(recovered).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      state: "RETRY",
      attempts: 1,
      nextRetryAt: NOW,
      updatedAt: NOW,
    });
    expect(String(updates[0].lastError)).toContain("lease expired");
  });

  it("fails a stale row when the retry budget is exhausted", async () => {
    const { updates } = setupReclaim([
      { id: "pub-2", jobId: "job-2", attempts: 4, maxAttempts: 5 },
    ]);

    const recovered = await reclaimStaleSendingPublications(NOW);

    expect(recovered).toBe(1);
    expect(updates[0]).toMatchObject({
      state: "FAILED",
      attempts: 5,
      nextRetryAt: null,
      updatedAt: NOW,
    });
    expect(String(updates[0].lastError)).toContain("retry limit");
  });

  it("serializes recovery with FOR UPDATE SKIP LOCKED", async () => {
    const { forFn } = setupReclaim([]);

    const recovered = await reclaimStaleSendingPublications(NOW);

    expect(recovered).toBe(0);
    expect(forFn).toHaveBeenCalledWith("update", { skipLocked: true });
  });

  it("only selects SENDING rows older than the lease cutoff", async () => {
    const { whereSelectFn } = setupReclaim([]);

    await reclaimStaleSendingPublications(NOW);

    expect(whereSelectFn).toHaveBeenCalledTimes(1);
  });
});

describe("processTelegramOutbox stale recovery", () => {
  it("recovers stale SENDING rows before the claim cycle", async () => {
    mocks.mockGetConfig.mockReturnValue({
      ok: false,
      reason: "TELEGRAM_BOT_TOKEN is not configured",
    });
    const { updates } = setupReclaim([
      { id: "pub-3", jobId: "job-3", attempts: 1, maxAttempts: 5 },
    ]);

    const result = await processTelegramOutbox(10);

    expect(result).toMatchObject({
      configured: false,
      recovered: 1,
      claimed: 0,
      sent: 0,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0].state).toBe("RETRY");
  });
});

describe("processTelegramOutbox claiming", () => {
  it("includes queued rows when nextRetryAt is NULL", async () => {
    mocks.mockGetConfig.mockReturnValue({ ok: true, config: CONFIG });
    const { whereSelectFn } = setupDelivery({ claimed: [] });

    await processTelegramOutbox(1);

    // First WHERE handles stale SENDING rows; second handles due publications.
    const claimPredicate = whereSelectFn.mock.calls[1]?.[0];
    expect(claimPredicate).toBeDefined();

    const compiled = new PgDialect().sqlToQuery(claimPredicate);
    expect(compiled.sql).toMatch(/"next_retry_at"\s+is null/i);
    expect(compiled.sql).toMatch(/"next_retry_at"\s*<=/i);
  });
});
describe("processTelegramOutbox delivery", () => {
  it("delivers the branded photo with an APPLY NOW vacancy button", async () => {
    mocks.mockGetConfig.mockReturnValue({ ok: true, config: CONFIG });
    const { deliveryUpdates } = setupDelivery();

    vi.mocked(buildTelegramPublicationText).mockReturnValue({
      url: JOB_URL,
    } as never);
    vi.mocked(renderTelegramMessage).mockReturnValue("<b>Caption</b>");
    vi.mocked(telegramBannerUrl).mockReturnValue(BANNER_URL);
    vi.mocked(sendTelegramPhoto).mockResolvedValue({
      ok: true,
      messageId: "99",
    });

    const result = await processTelegramOutbox(10);

    expect(result).toMatchObject({
      configured: true,
      recovered: 0,
      claimed: 1,
      sent: 1,
      retried: 0,
      failed: 0,
      skipped: 0,
    });
    expect(buildTelegramPublicationText).toHaveBeenCalledWith(
      expect.objectContaining({
        id: JOB_ID,
        categoryName: "Aviation",
        experienceMin: 3,
        experienceMax: 5,
        educationRequirements: "Valid ATPL.",
        requirements: "1,500 flight hours.",
      }),
    );
    expect(sendTelegramPhoto).toHaveBeenCalledWith(CONFIG, {
      photoUrl: BANNER_URL,
      caption: "<b>Caption</b>",
      inlineKeyboard: [[{ text: "APPLY NOW", url: JOB_URL }]],
    });
    expect(deliveryUpdates).toContainEqual(
      expect.objectContaining({
        state: "SENT",
        attempts: 1,
        telegramMessageId: "99",
      }),
    );
  });

  it("schedules a retry when Telegram reports a transient photo error", async () => {
    mocks.mockGetConfig.mockReturnValue({ ok: true, config: CONFIG });
    const { deliveryUpdates } = setupDelivery();

    vi.mocked(buildTelegramPublicationText).mockReturnValue({
      url: JOB_URL,
    } as never);
    vi.mocked(renderTelegramMessage).mockReturnValue("<b>Caption</b>");
    vi.mocked(telegramBannerUrl).mockReturnValue(BANNER_URL);
    vi.mocked(sendTelegramPhoto).mockResolvedValue({
      ok: false,
      retryable: true,
      retryAfterSeconds: 30,
      error: "Telegram rate limited the request",
    });

    const result = await processTelegramOutbox(10);

    expect(result).toMatchObject({
      configured: true,
      claimed: 1,
      sent: 0,
      retried: 1,
      failed: 0,
    });
    expect(deliveryUpdates).toContainEqual(
      expect.objectContaining({
        state: "RETRY",
        attempts: 1,
        lastError: "Telegram rate limited the request",
      }),
    );
  });

  it("fails permanently when Telegram rejects the photo", async () => {
    mocks.mockGetConfig.mockReturnValue({ ok: true, config: CONFIG });
    const { deliveryUpdates } = setupDelivery();

    vi.mocked(buildTelegramPublicationText).mockReturnValue({
      url: JOB_URL,
    } as never);
    vi.mocked(renderTelegramMessage).mockReturnValue("<b>Caption</b>");
    vi.mocked(telegramBannerUrl).mockReturnValue(BANNER_URL);
    vi.mocked(sendTelegramPhoto).mockResolvedValue({
      ok: false,
      retryable: false,
      error: "Telegram rejected the message (400)",
    });

    const result = await processTelegramOutbox(10);

    expect(result).toMatchObject({
      configured: true,
      claimed: 1,
      sent: 0,
      retried: 0,
      failed: 1,
    });
    expect(deliveryUpdates).toContainEqual(
      expect.objectContaining({
        state: "FAILED",
        attempts: 1,
        lastError: "Telegram rejected the message (400)",
        nextRetryAt: null,
      }),
    );
  });
});
