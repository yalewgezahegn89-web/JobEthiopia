import { normalizeTelegramApiBaseUrl } from "./config";
import type { TelegramBotConfig } from "./config";

export type TelegramSendResult =
  | { ok: true; messageId: string }
  | {
      ok: false;
      retryable: boolean;
      retryAfterSeconds?: number;
      error: string;
    };

export interface TelegramInlineKeyboardButton {
  text: string;
  url: string;
}

/** Telegram expects an array of rows, and each row is an array of buttons. */
export type TelegramInlineKeyboard = TelegramInlineKeyboardButton[][];

export interface TelegramPhotoMessage {
  photoUrl: string;
  caption?: string;
  inlineKeyboard?: TelegramInlineKeyboard;
}

interface TelegramApiResponse {
  ok?: boolean;
  description?: string;
  result?: { message_id?: number | string };
  parameters?: { retry_after?: number };
}

const REQUEST_TIMEOUT_MS = 10_000;

function parseResponse(body: string): TelegramApiResponse | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as TelegramApiResponse;
  } catch {
    return null;
  }
}

function normalizeInlineKeyboard(
  keyboard: TelegramInlineKeyboard | undefined,
): TelegramInlineKeyboard | undefined {
  if (!keyboard) return undefined;

  const rows = keyboard
    .map((row) =>
      row.filter(
        (button) =>
          typeof button?.text === "string" &&
          button.text.length > 0 &&
          typeof button?.url === "string" &&
          button.url.length > 0,
      ),
    )
    .filter((row) => row.length > 0);

  return rows.length > 0 ? rows : undefined;
}

/**
 * Sends one request through the Telegram Bot API.
 *
 * The bot token is only ever placed in the request path and is never logged or
 * included in returned errors. HTTP 429 and 5xx responses are reported as
 * retryable; 4xx responses (bad chat id, blocked bot, malformed message) are
 * permanent.
 *
 * The abort timer spans both the network request and reading the response body,
 * so a stalled body cannot hold the worker past the timeout.
 */
async function postTelegram(
  config: TelegramBotConfig,
  method: string,
  payload: Record<string, unknown>,
): Promise<TelegramSendResult> {
  const apiBase = normalizeTelegramApiBaseUrl(config.apiBaseUrl);
  if (!apiBase.ok) {
    return {
      ok: false,
      retryable: false,
      error: "Telegram API base URL is not allowed",
    };
  }

  const url = `${apiBase.baseUrl}/bot${config.botToken}/${method}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
      cache: "no-store",
    });

    const bodyText = await response.text();
    const body = parseResponse(bodyText);
    const retryAfterSeconds = body?.parameters?.retry_after;

    if (response.ok && body?.ok !== false) {
      const messageId = body?.result?.message_id;
      if (messageId === undefined || messageId === null) {
        return {
          ok: false,
          retryable: true,
          error: "Telegram response missing message id",
        };
      }
      return { ok: true, messageId: String(messageId) };
    }

    if (response.status === 429) {
      return {
        ok: false,
        retryable: true,
        retryAfterSeconds,
        error: "Telegram rate limited the request",
      };
    }

    if (response.status >= 500) {
      return {
        ok: false,
        retryable: true,
        error: `Telegram server error (${response.status})`,
      };
    }

    return {
      ok: false,
      retryable: false,
      error: `Telegram rejected the message (${response.status})`,
    };
  } catch {
    return { ok: false, retryable: true, error: "Telegram request failed" };
  } finally {
    clearTimeout(timeout);
  }
}

/** Sends one HTML-formatted message through the Telegram Bot API. */
export async function sendTelegramMessage(
  config: TelegramBotConfig,
  text: string,
): Promise<TelegramSendResult> {
  return postTelegram(config, "sendMessage", {
    chat_id: config.channelId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: false,
  });
}

/**
 * Sends one photo with an HTML caption and optional inline keyboard buttons.
 *
 * The caption is limited to 1024 characters by Telegram; callers are
 * responsible for producing a safe, escaped caption.
 */
export async function sendTelegramPhoto(
  config: TelegramBotConfig,
  message: TelegramPhotoMessage,
): Promise<TelegramSendResult> {
  const photoUrl = message.photoUrl.trim();
  if (!photoUrl) {
    return {
      ok: false,
      retryable: false,
      error: "Telegram photo URL is required",
    };
  }

  const payload: Record<string, unknown> = {
    chat_id: config.channelId,
    photo: photoUrl,
    parse_mode: "HTML",
  };

  if (message.caption && message.caption.length > 0) {
    payload.caption = message.caption;
  }

  const keyboard = normalizeInlineKeyboard(message.inlineKeyboard);
  if (keyboard) {
    payload.reply_markup = { inline_keyboard: keyboard };
  }

  return postTelegram(config, "sendPhoto", payload);
}
