import dns from "node:dns";
import net from "node:net";
import http from "node:http";
import https from "node:https";

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10_000;
const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const n = ip.toLowerCase();
  if (n === "::1" || n === "::") return true;
  if (n.startsWith("fc") || n.startsWith("fd")) return true;
  if (n.startsWith("fe80")) return true;
  return false;
}

export function isPrivateIP(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true;
}

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

function validateScheme(rawUrl: string, httpsOnly = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfError(`Invalid URL: ${rawUrl}`);
  }
  if (httpsOnly) {
    if (parsed.protocol !== "https:") {
      throw new SsrfError(
        `Blocked URL scheme "${parsed.protocol}" — only https is allowed`,
      );
    }
  } else if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new SsrfError(
      `Blocked URL scheme "${parsed.protocol}" — only http and https are allowed`,
    );
  }
  if (!parsed.hostname) {
    throw new SsrfError("URL has no hostname");
  }
  return parsed;
}

function resolveIp(hostname: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dns.resolve4(hostname, (err4, addresses4) => {
      const ipv4s = err4 ? [] : addresses4;
      dns.resolve6(hostname, (err6, addresses6) => {
        const ipv6s = err6 ? [] : addresses6;
        const all = [...ipv4s, ...ipv6s];
        if (all.length === 0) {
          const dnsErr = err4 || err6;
          reject(
            new SsrfError(
              `DNS resolution failed for "${hostname}": ${dnsErr?.message || "no addresses"}`,
            ),
          );
          return;
        }
        resolve(all);
      });
    });
  });
}

async function resolveAndValidateIp(hostname: string): Promise<string[]> {
  const addresses = await resolveIp(hostname);
  for (const addr of addresses) {
    if (isPrivateIP(addr)) {
      throw new SsrfError(
        `Resolved hostname "${hostname}" to a blocked private/reserved address`,
      );
    }
  }
  return addresses;
}

function assertWithinBudget(deadline: number): void {
  if (Date.now() > deadline) {
    throw new SsrfError("Request timed out");
  }
}

function buildValidatedLookup(addresses: string[]) {
  const pool = addresses.map((address) => ({
    address,
    family: net.isIPv4(address) ? 4 : 6,
  }));

  return (
    _hostname: string,
    options: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    const requestedFamily =
      typeof options.family === "number" ? options.family : 0;
    const candidates =
      requestedFamily === 0
        ? pool
        : pool.filter((entry) => entry.family === requestedFamily);

    if (candidates.length === 0) {
      callback(
        new SsrfError(
          "No validated address available for the requested address family",
        ) as NodeJS.ErrnoException,
        [],
      );
      return;
    }

    if (options.all) {
      callback(null, candidates.map((entry) => ({ ...entry })));
      return;
    }

    const chosen =
      requestedFamily === 0
        ? (candidates.find((entry) => entry.family === 4) ?? candidates[0])
        : candidates[0];
    callback(null, chosen.address, chosen.family);
  };
}

function fetchOnce(
  url: URL,
  method: string,
  signal: AbortSignal,
  validatedAddresses: string[],
  maxBytes?: number,
  headers?: Record<string, string>,
  body?: string,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body?: string }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    // Only copy the headers when present so callers that forwarded none keep
    // observing `headers: undefined` on the underlying request options.
    let requestHeaders: Record<string, string> | undefined =
      headers === undefined ? undefined : { ...headers };
    // A known-length body avoids chunked encoding and lets servers reject
    // oversized payloads up front. Never overrides an explicit header.
    if (body !== undefined && !hasHeader(requestHeaders ?? {}, "content-length")) {
      requestHeaders = {
        ...(requestHeaders ?? {}),
        "content-length": String(Buffer.byteLength(body, "utf8")),
      };
    }
    const opts: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method,
      signal,
      timeout: TIMEOUT_MS,
      lookup: buildValidatedLookup(validatedAddresses),
      headers: requestHeaders,
    };
    const req = mod.request(opts, (res) => {
      if (maxBytes === undefined) {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
        return;
      }

      const chunks: Buffer[] = [];
      let received = 0;
      let aborted = false;

      res.on("data", (chunk: Buffer) => {
        if (aborted) return;
        received += chunk.length;
        if (received > maxBytes) {
          aborted = true;
          req.destroy();
          reject(new SsrfError(`Response body exceeded ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (aborted) return;
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new SsrfError("Request timed out"));
    });
    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

function hasHeader(
  headers: Record<string, string>,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function resolveLocation(location: string, base: URL): URL {
  try {
    return new URL(location);
  } catch {
    return new URL(location, base);
  }
}

export interface SsrfFetchOptions {
  method?: string;
  /**
   * When provided, the response body is captured (UTF-8) and returned as
   * `text` on the result, bounded to at most this many bytes. Without this
   * option the body is discarded and no `text` key is present.
   */
  maxBytes?: number;
  /**
   * Optional request headers for authenticated, server-side API calls (for
   * example a Graph API bearer token). Headers are only forwarded to the
   * exact originally requested origin (scheme + host + port), never to a
   * cross-origin redirect.
   */
  headers?: Record<string, string>;
  /**
   * Optional UTF-8 request body (for example a form-encoded POST body). It is
   * sent only to the originally requested origin across redirects, exactly
   * like the headers above, and never to a cross-origin redirect target.
   */
  body?: string;
  /**
   * Optional hostname allowlist check applied to the initial URL and every
   * redirect destination. When provided, a destination whose hostname is not
   * allowed is rejected before DNS resolution/connection.
   */
  isAllowedHostname?: (hostname: string) => boolean;
  /**
   * When true, only HTTPS URLs are allowed (initial URL and redirects).
   */
  httpsOnly?: boolean;
}

function sanitizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
    safe[name] = value;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export interface SsrfFetchResult {
  ok: boolean;
  status: number;
  /** Present only when the request supplied a `maxBytes` body bound. */
  text?: string;
}

function assertAllowedHostname(
  url: URL,
  isAllowedHostname?: (hostname: string) => boolean,
): void {
  if (!isAllowedHostname) return;
  if (!isAllowedHostname(url.hostname)) {
    throw new SsrfError(
      `Blocked redirect/URL hostname "${url.hostname}" by allowlist`,
    );
  }
}

function isCloudflareWorkersRuntime(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return typeof nav?.userAgent === "string" && nav.userAgent === "Cloudflare-Workers";
}

async function readBodyTextWithLimit(
  response: Response,
  maxBytes?: number,
): Promise<string | undefined> {
  if (maxBytes === undefined) {
    // Discard body without reading into memory.
    try {
      await response.arrayBuffer();
    } catch {
      // ignore
    }
    return undefined;
  }

  if (!response.body) {
    const text = await response.text();
    const size = new TextEncoder().encode(text).byteLength;
    if (size > maxBytes) {
      throw new SsrfError(`Response body exceeded ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new SsrfError(`Response body exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

async function ssrfFetchCloudflare(
  rawUrl: string,
  options: SsrfFetchOptions = {},
): Promise<SsrfFetchResult> {
  const parsed = validateScheme(rawUrl, options.httpsOnly === true);
  // Cloudflare Workers cannot perform Node-style DNS IP pinning. Fail closed
  // unless the caller constrains destinations to an explicit hostname allowlist.
  if (!options.isAllowedHostname) {
    throw new SsrfError(
      "Cloudflare SSRF transport requires an explicit hostname allowlist",
    );
  }
  assertAllowedHostname(parsed, options.isAllowedHostname);

  const method = (options.method ?? "GET").toUpperCase();
  const requestHeaders = sanitizeHeaders(options.headers);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const deadline = Date.now() + TIMEOUT_MS;

  try {
    let currentUrl = parsed;
    let hops = 0;

    while (hops <= MAX_REDIRECTS) {
      assertWithinBudget(deadline);

      const sameOrigin = currentUrl.origin === parsed.origin;
      const hopHeaders = requestHeaders && sameOrigin ? requestHeaders : undefined;
      const hopBody = options.body !== undefined && sameOrigin ? options.body : undefined;

      let response: Response;
      try {
        response = await fetch(currentUrl.toString(), {
          method,
          headers: hopHeaders,
          body: hopBody,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (err instanceof SsrfError) throw err;
        if (
          err instanceof Error &&
          (err.name === "AbortError" || err.message.includes("abort"))
        ) {
          throw new SsrfError("Request timed out");
        }
        throw err;
      }

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        // Drain/ignore redirect body.
        try {
          await response.arrayBuffer();
        } catch {
          // ignore
        }
        hops += 1;
        if (hops > MAX_REDIRECTS) {
          throw new SsrfError(`Too many redirects (max ${MAX_REDIRECTS})`);
        }
        const redirectUrl = resolveLocation(location, currentUrl);
        validateScheme(redirectUrl.toString(), options.httpsOnly === true);
        assertAllowedHostname(redirectUrl, options.isAllowedHostname);
        assertWithinBudget(deadline);
        currentUrl = redirectUrl;
        continue;
      }

      const text = await readBodyTextWithLimit(response, options.maxBytes);
      return {
        ok: response.status >= 200 && response.status < 400,
        status: response.status,
        ...(options.maxBytes !== undefined && text !== undefined ? { text } : {}),
      };
    }

    throw new SsrfError(`Too many redirects (max ${MAX_REDIRECTS})`);
  } catch (err) {
    if (err instanceof SsrfError) throw err;
    if (
      err instanceof Error &&
      (err.name === "AbortError" || err.message.includes("abort"))
    ) {
      throw new SsrfError("Request timed out");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function ssrfFetchNode(
  rawUrl: string,
  options: SsrfFetchOptions = {},
): Promise<SsrfFetchResult> {
  const parsed = validateScheme(rawUrl, options.httpsOnly === true);
  assertAllowedHostname(parsed, options.isAllowedHostname);
  const method = (options.method ?? "GET").toUpperCase();
  const requestHeaders = sanitizeHeaders(options.headers);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const deadline = Date.now() + TIMEOUT_MS;

  try {
    let currentUrl = parsed;
    let validatedAddresses = await resolveAndValidateIp(currentUrl.hostname);
    assertWithinBudget(deadline);
    let hops = 0;

    while (hops <= MAX_REDIRECTS) {
      // Only forward credentials to the exact original origin. A redirect
      // that changes scheme or port (even on the same hostname) must not
      // receive the Authorization header.
      const hopHeaders =
        requestHeaders && currentUrl.origin === parsed.origin
          ? requestHeaders
          : undefined;
      const hopBody =
        options.body !== undefined && currentUrl.origin === parsed.origin
          ? options.body
          : undefined;

      const result = await fetchOnce(
        currentUrl,
        method,
        controller.signal,
        validatedAddresses,
        options.maxBytes,
        hopHeaders,
        hopBody,
      );

      if (
        result.statusCode >= 300 &&
        result.statusCode < 400 &&
        result.headers.location
      ) {
        hops += 1;
        if (hops > MAX_REDIRECTS) {
          throw new SsrfError(
            `Too many redirects (max ${MAX_REDIRECTS})`,
          );
        }

        const redirectUrl = resolveLocation(result.headers.location, currentUrl);
        validateScheme(redirectUrl.toString(), options.httpsOnly === true);
        assertAllowedHostname(redirectUrl, options.isAllowedHostname);
        validatedAddresses = await resolveAndValidateIp(redirectUrl.hostname);
        assertWithinBudget(deadline);
        currentUrl = redirectUrl;
        continue;
      }

      return {
        ok: result.statusCode >= 200 && result.statusCode < 400,
        status: result.statusCode,
        ...(options.maxBytes !== undefined && result.body !== undefined
          ? { text: result.body }
          : {}),
      };
    }

    throw new SsrfError(
      `Too many redirects (max ${MAX_REDIRECTS})`,
    );
  } catch (err) {
    if (err instanceof SsrfError) throw err;
    if (
      err instanceof Error &&
      (err.name === "AbortError" || err.message.includes("abort"))
    ) {
      throw new SsrfError("Request timed out");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function ssrfFetch(
  rawUrl: string,
  options: SsrfFetchOptions = {},
): Promise<SsrfFetchResult> {
  if (isCloudflareWorkersRuntime()) {
    return ssrfFetchCloudflare(rawUrl, options);
  }
  return ssrfFetchNode(rawUrl, options);
}
