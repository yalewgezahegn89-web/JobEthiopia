import { describe, it, expect, vi, afterEach } from "vitest";
import { sendTelegramMessage, sendTelegramPhoto } from "../client";

const CONFIG = {
  botToken: "123:secret-token",
  channelId: "@jobs",
  apiBaseUrl: "https://api.telegram.org/",
};

const PHOTO_URL =
  "https://jobethiopia.et/telegram/jobethiopia-telegram-banner.png";
const JOB_URL = "https://jobethiopia.et/jobs/job-1";

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sendTelegramMessage", () => {
  it("posts an HTML message and returns the message id", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response(200, { ok: true, result: { message_id: 42 } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTelegramMessage(CONFIG, "<b>Hello</b>");

    expect(result).toEqual({ ok: true, messageId: "42" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bot123:secret-token/sendMessage",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: "@jobs",
          text: "<b>Hello</b>",
          parse_mode: "HTML",
          disable_web_page_preview: false,
        }),
      }),
    );
  });

  it("classifies 429 as retryable and preserves retry_after", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(429, {
          ok: false,
          parameters: { retry_after: 30 },
        }),
      ),
    );

    expect(await sendTelegramMessage(CONFIG, "hi")).toEqual({
      ok: false,
      retryable: true,
      retryAfterSeconds: 30,
      error: "Telegram rate limited the request",
    });
  });

  it("classifies 5xx and network failures as retryable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(503, { ok: false })),
    );
    expect(await sendTelegramMessage(CONFIG, "hi")).toEqual({
      ok: false,
      retryable: true,
      error: "Telegram server error (503)",
    });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));
    expect(await sendTelegramMessage(CONFIG, "hi")).toEqual({
      ok: false,
      retryable: true,
      error: "Telegram request failed",
    });
  });

  it("classifies 4xx as permanent without leaking the bot token", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(response(400, { ok: false, description: "bad" })),
    );

    const result = await sendTelegramMessage(CONFIG, "hi");
    expect(result).toEqual({
      ok: false,
      retryable: false,
      error: "Telegram rejected the message (400)",
    });
    expect(JSON.stringify(result)).not.toContain(CONFIG.botToken);
  });

  it.each([
    ["plaintext HTTP", "http://api.telegram.org"],
    ["an unexpected host", "https://telegram.internal"],
    ["an alternate port", "https://api.telegram.org:8443"],
    ["credentials in the URL", "https://user:pass@api.telegram.org"],
    ["a query string", "https://api.telegram.org?x=1"],
    ["a path", "https://api.telegram.org/bot"],
  ])("refuses to send with %s and never exposes the token", async (_label, apiBaseUrl) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTelegramMessage(
      { ...CONFIG, apiBaseUrl },
      "hi",
    );

    expect(result).toEqual({
      ok: false,
      retryable: false,
      error: "Telegram API base URL is not allowed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(CONFIG.botToken);
  });

  it("treats a missing message id as a retryable failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(200, { ok: true, result: {} })),
    );
    expect(await sendTelegramMessage(CONFIG, "hi")).toEqual({
      ok: false,
      retryable: true,
      error: "Telegram response missing message id",
    });
  });
});

describe("sendTelegramPhoto", () => {
  it("posts a photo with an HTML caption and inline keyboard", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response(200, { ok: true, result: { message_id: 77 } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTelegramPhoto(CONFIG, {
      photoUrl: PHOTO_URL,
      caption: "<b>Caption</b>",
      inlineKeyboard: [[{ text: "APPLY NOW", url: JOB_URL }]],
    });

    expect(result).toEqual({ ok: true, messageId: "77" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bot123:secret-token/sendPhoto",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: "@jobs",
          photo: PHOTO_URL,
          parse_mode: "HTML",
          caption: "<b>Caption</b>",
          reply_markup: {
            inline_keyboard: [[{ text: "APPLY NOW", url: JOB_URL }]],
          },
        }),
      }),
    );
  });

  it("omits the caption and keyboard when they are not provided", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response(200, { ok: true, result: { message_id: 78 } }));
    vi.stubGlobal("fetch", fetchMock);

    await sendTelegramPhoto(CONFIG, { photoUrl: PHOTO_URL });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({
      chat_id: "@jobs",
      photo: PHOTO_URL,
      parse_mode: "HTML",
    });
  });

  it("preserves 429 retry handling and retry_after", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(429, {
          ok: false,
          parameters: { retry_after: 12 },
        }),
      ),
    );

    expect(
      await sendTelegramPhoto(CONFIG, { photoUrl: PHOTO_URL, caption: "Caption" }),
    ).toEqual({
      ok: false,
      retryable: true,
      retryAfterSeconds: 12,
      error: "Telegram rate limited the request",
    });
  });

  it("classifies Telegram 4xx errors as permanent without leaking the token", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(response(400, { ok: false, description: "bad photo" })),
    );

    const result = await sendTelegramPhoto(CONFIG, {
      photoUrl: PHOTO_URL,
      caption: "Caption",
    });
    expect(result).toEqual({
      ok: false,
      retryable: false,
      error: "Telegram rejected the message (400)",
    });
    expect(JSON.stringify(result)).not.toContain(CONFIG.botToken);
  });

  it("classifies network failures as retryable and requires an image URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));
    expect(await sendTelegramPhoto(CONFIG, { photoUrl: PHOTO_URL })).toEqual({
      ok: false,
      retryable: true,
      error: "Telegram request failed",
    });

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await sendTelegramPhoto(CONFIG, { photoUrl: "   ", caption: "Caption" }),
    ).toEqual({
      ok: false,
      retryable: false,
      error: "Telegram photo URL is required",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a missing photo message id as a retryable failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(200, { ok: true, result: {} })),
    );

    expect(await sendTelegramPhoto(CONFIG, { photoUrl: PHOTO_URL })).toEqual({
      ok: false,
      retryable: true,
      error: "Telegram response missing message id",
    });
  });

  it("keeps the timeout active while reading the response body", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            }),
        } as Response),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = sendTelegramPhoto(CONFIG, { photoUrl: PHOTO_URL });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({
      ok: false,
      retryable: true,
      error: "Telegram request failed",
    });
  });
});
