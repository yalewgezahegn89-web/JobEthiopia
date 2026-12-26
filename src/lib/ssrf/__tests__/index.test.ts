import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from "vitest";

const mocks = vi.hoisted(() => ({
  mockResolve4: vi.fn(),
  mockResolve6: vi.fn(),
  mockIsIPv4: vi.fn(),
  mockIsIPv6: vi.fn(),
  mockRequest: vi.fn(),
}));

vi.mock("node:dns", () => ({
  default: {
    resolve4: (...args: unknown[]) => mocks.mockResolve4(...args),
    resolve6: (...args: unknown[]) => mocks.mockResolve6(...args),
  },
}));

vi.mock("node:net", () => ({
  default: {
    isIPv4: (...args: unknown[]) => mocks.mockIsIPv4(...args),
    isIPv6: (...args: unknown[]) => mocks.mockIsIPv6(...args),
  },
}));

vi.mock("node:http", () => ({
  default: { request: mocks.mockRequest },
}));

vi.mock("node:https", () => ({
  default: { request: mocks.mockRequest },
}));

import { ssrfFetch, isPrivateIP, SsrfError } from "../index";

function setupHttpMock(statusCode: number, headers: Record<string, string> = {}) {
  mocks.mockRequest.mockImplementation(
    (_opts: unknown, cb: unknown) => {
      if (typeof cb === "function") {
        const fakeResponse = { statusCode, headers, resume: vi.fn() };
        const fakeReq = {
          on: vi.fn(),
          end: vi.fn(() => { cb(fakeResponse); }),
          destroy: vi.fn(),
        };
        return fakeReq;
      }
      const fakeReq = {
        on: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      };
      return fakeReq;
    },
  );
}

function setupRedirectThen(
  redirectCode: number,
  location: string,
  finalCode: number,
) {
  let call = 0;
  mocks.mockRequest.mockImplementation(
    (_opts: unknown, cb: unknown) => {
      if (typeof cb !== "function") {
        return { on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
      }
      call++;
      const code = call === 1 ? redirectCode : finalCode;
      const hdrs = call === 1 ? { location } : {};
      const fakeResponse = { statusCode: code, headers: hdrs, resume: vi.fn() };
      const fakeReq = {
        on: vi.fn(),
        end: vi.fn(() => { cb(fakeResponse); }),
        destroy: vi.fn(),
      };
      return fakeReq;
    },
  );
}

function setupRedirectMockSequence(
  responses: Array<{ statusCode: number; headers: Record<string, string> }>,
) {
  let call = 0;
  mocks.mockRequest.mockImplementation(
    (_opts: unknown, cb: unknown) => {
      if (typeof cb !== "function") {
        return { on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
      }
      const resp = responses[call] || responses[responses.length - 1];
      call++;
      const fakeResponse = { statusCode: resp.statusCode, headers: resp.headers, resume: vi.fn() };
      const fakeReq = {
        on: vi.fn(),
        end: vi.fn(() => { cb(fakeResponse); }),
        destroy: vi.fn(),
      };
      return fakeReq;
    },
  );
}

type CapturedLookupFn = (
  hostname: string,
  options: { family?: number; all?: boolean },
  callback: (
    err: unknown,
    address?: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

type CapturedRequestOpts = {
  hostname?: string;
  port?: number;
  path?: string;
  method?: string;
  rejectUnauthorized?: unknown;
  headers?: Record<string, string>;
  lookup?: CapturedLookupFn;
};

function setupCapturingHttp(
  responses: Array<{ statusCode: number; headers: Record<string, string> }> = [
    { statusCode: 200, headers: {} },
  ],
): CapturedRequestOpts[] {
  const captured: CapturedRequestOpts[] = [];
  mocks.mockRequest.mockImplementation(
    (opts: unknown, cb: unknown) => {
      captured.push(
        (opts ?? {}) as CapturedRequestOpts,
      );
      if (typeof cb !== "function") {
        return { on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
      }
      const resp =
        responses[captured.length - 1] || responses[responses.length - 1];
      const fakeResponse = { statusCode: resp.statusCode, headers: resp.headers, resume: vi.fn() };
      const fakeReq = {
        on: vi.fn(),
        end: vi.fn(() => { cb(fakeResponse); }),
        destroy: vi.fn(),
      };
      return fakeReq;
    },
  );
  return captured;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mockIsIPv4.mockImplementation((ip: string) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
  mocks.mockIsIPv6.mockImplementation((ip: string) => ip.includes(":"));
  mocks.mockResolve4.mockImplementation(
    (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
      cb(new Error("ENOTFOUND"));
    },
  );
  mocks.mockResolve6.mockImplementation(
    (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
      cb(new Error("ENOTFOUND"));
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isPrivateIP", () => {
  describe("IPv4 private/reserved", () => {
    it("rejects 0.0.0.0/8", () => {
      expect(isPrivateIP("0.0.0.0")).toBe(true);
      expect(isPrivateIP("0.255.255.255")).toBe(true);
    });

    it("rejects 10.0.0.0/8", () => {
      expect(isPrivateIP("10.0.0.1")).toBe(true);
      expect(isPrivateIP("10.255.255.255")).toBe(true);
    });

    it("rejects 127.0.0.0/8", () => {
      expect(isPrivateIP("127.0.0.1")).toBe(true);
      expect(isPrivateIP("127.255.255.255")).toBe(true);
    });

    it("rejects 169.254.0.0/16", () => {
      expect(isPrivateIP("169.254.0.1")).toBe(true);
      expect(isPrivateIP("169.254.255.255")).toBe(true);
    });

    it("rejects 172.16.0.0/12", () => {
      expect(isPrivateIP("172.16.0.1")).toBe(true);
      expect(isPrivateIP("172.31.255.255")).toBe(true);
    });

    it("allows 172.15.0.1", () => {
      expect(isPrivateIP("172.15.0.1")).toBe(false);
    });

    it("allows 172.32.0.1", () => {
      expect(isPrivateIP("172.32.0.1")).toBe(false);
    });

    it("rejects 192.168.0.0/16", () => {
      expect(isPrivateIP("192.168.0.1")).toBe(true);
      expect(isPrivateIP("192.168.255.255")).toBe(true);
    });
  });

  describe("IPv4 public", () => {
    it("accepts 8.8.8.8", () => {
      expect(isPrivateIP("8.8.8.8")).toBe(false);
    });

    it("accepts 1.1.1.1", () => {
      expect(isPrivateIP("1.1.1.1")).toBe(false);
    });
  });

  describe("IPv6", () => {
    it("rejects ::1", () => {
      expect(isPrivateIP("::1")).toBe(true);
    });

    it("rejects ::", () => {
      expect(isPrivateIP("::")).toBe(true);
    });

    it("rejects fc00::1", () => {
      expect(isPrivateIP("fc00::1")).toBe(true);
    });

    it("rejects fd00::1", () => {
      expect(isPrivateIP("fd00::1")).toBe(true);
    });

    it("rejects fe80::1", () => {
      expect(isPrivateIP("fe80::1")).toBe(true);
    });

    it("accepts 2606:4700::1", () => {
      expect(isPrivateIP("2606:4700::1")).toBe(false);
    });

    it("accepts 2001:db8::1", () => {
      expect(isPrivateIP("2001:db8::1")).toBe(false);
    });
  });

  describe("unknown format", () => {
    it("treats non-IP as private", () => {
      expect(isPrivateIP("not-an-ip")).toBe(true);
    });
  });
});

describe("ssrfFetch", () => {
  describe("scheme validation", () => {
    it("rejects ftp://", async () => {
      await expect(ssrfFetch("ftp://example.com")).rejects.toThrow(SsrfError);
    });

    it("rejects file://", async () => {
      await expect(ssrfFetch("file:///etc/passwd")).rejects.toThrow(SsrfError);
    });

    it("rejects data:", async () => {
      await expect(ssrfFetch("data:text/html,hi")).rejects.toThrow(SsrfError);
    });

    it("rejects javascript:", async () => {
      await expect(ssrfFetch("javascript:alert(1)")).rejects.toThrow(SsrfError);
    });

    it("rejects invalid URL", async () => {
      await expect(ssrfFetch("not-a-url")).rejects.toThrow(SsrfError);
    });

    it("accepts http://", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(200);
      const result = await ssrfFetch("http://example.com");
      expect(result.ok).toBe(true);
      expect(result.status).toBe(200);
    });

    it("accepts https://", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(200);
      const result = await ssrfFetch("https://example.com");
      expect(result.ok).toBe(true);
    });
  });

  describe("IP blocking via DNS", () => {
    it("blocks 127.0.0.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["127.0.0.1"]),
      );
      await expect(ssrfFetch("http://internal.test")).rejects.toThrow(SsrfError);
    });

    it("blocks 10.0.0.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["10.0.0.1"]),
      );
      await expect(ssrfFetch("http://internal.test")).rejects.toThrow(SsrfError);
    });

    it("blocks 172.16.0.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["172.16.0.1"]),
      );
      await expect(ssrfFetch("http://internal.test")).rejects.toThrow(SsrfError);
    });

    it("blocks 192.168.1.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["192.168.1.1"]),
      );
      await expect(ssrfFetch("http://internal.test")).rejects.toThrow(SsrfError);
    });

    it("blocks 169.254.169.254 (cloud metadata)", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["169.254.169.254"]),
      );
      await expect(ssrfFetch("http://metadata.test")).rejects.toThrow(SsrfError);
    });

    it("blocks 0.0.0.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["0.0.0.1"]),
      );
      await expect(ssrfFetch("http://zero.test")).rejects.toThrow(SsrfError);
    });

    it("blocks IPv6 ::1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null) => void) => cb(new Error("ENOTFOUND")),
      );
      mocks.mockResolve6.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["::1"]),
      );
      await expect(ssrfFetch("http://ipv6.test")).rejects.toThrow(SsrfError);
    });

    it("blocks IPv6 fc00::1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null) => void) => cb(new Error("ENOTFOUND")),
      );
      mocks.mockResolve6.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["fc00::1"]),
      );
      await expect(ssrfFetch("http://ipv6.test")).rejects.toThrow(SsrfError);
    });

    it("blocks IPv6 fe80::1", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null) => void) => cb(new Error("ENOTFOUND")),
      );
      mocks.mockResolve6.mockImplementation(
        (_h: string, cb: (err: Error | null, addrs?: string[]) => void) => cb(null, ["fe80::1"]),
      );
      await expect(ssrfFetch("http://ipv6.test")).rejects.toThrow(SsrfError);
    });

    it("allows public IP 8.8.8.8", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(200);
      const result = await ssrfFetch("http://example.com");
      expect(result.ok).toBe(true);
    });

    it("allows public IP 1.1.1.1", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["1.1.1.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(200);
      const result = await ssrfFetch("http://example.com");
      expect(result.ok).toBe(true);
    });

    it("fails on DNS resolution error", async () => {
      mocks.mockResolve4.mockImplementation(
        (_h: string, cb: (err: Error | null) => void) => cb(new Error("ENOTFOUND")),
      );
      mocks.mockResolve6.mockImplementation(
        (_h: string, cb: (err: Error | null) => void) => cb(new Error("ENOTFOUND")),
      );
      await expect(ssrfFetch("http://nonexistent.invalid")).rejects.toThrow(SsrfError);
    });
  });

  describe("redirect handling", () => {
    it("follows safe redirect", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else if (h === "b.com") cb(null, ["1.1.1.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupRedirectThen(302, "http://b.com/final", 200);
      const result = await ssrfFetch("http://a.com");
      expect(result.ok).toBe(true);
    });

    it("blocks redirect to private IP", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else if (h === "internal.test") cb(null, ["10.0.0.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupRedirectThen(302, "http://internal.test/secret", 200);
      await expect(ssrfFetch("http://a.com")).rejects.toThrow(SsrfError);
    });

    it("blocks redirect to ftp:// scheme", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupRedirectThen(302, "ftp://files.test/payload", 200);
      await expect(ssrfFetch("http://a.com")).rejects.toThrow(SsrfError);
    });

    it("rejects too many redirects", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupRedirectMockSequence(
        Array.from({ length: 10 }, (_, i) => ({
          statusCode: 302,
          headers: { location: `http://a.com/r${i + 1}` },
        })),
      );
      await expect(ssrfFetch("http://a.com")).rejects.toThrow(SsrfError);
    });

    it("blocks redirect to private IP after safe initial resolve", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else if (h === "evil.com") cb(null, ["127.0.0.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupRedirectThen(301, "http://evil.com/admin", 200);
      await expect(ssrfFetch("http://a.com")).rejects.toThrow(SsrfError);
    });
  });

  describe("credential header forwarding", () => {
    const HEADERS = { Authorization: "Bearer secret-token" };

    function resolvePublic() {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else if (h === "b.com") cb(null, ["1.1.1.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
    }

    it("forwards headers on a same-origin redirect", async () => {
      resolvePublic();
      const captured = setupCapturingHttp([
        { statusCode: 302, headers: { location: "http://a.com/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", { headers: HEADERS });

      expect(captured).toHaveLength(2);
      expect(captured[0].headers).toEqual(HEADERS);
      expect(captured[1].headers).toEqual(HEADERS);
    });

    it("drops headers when the redirect changes scheme", async () => {
      resolvePublic();
      const captured = setupCapturingHttp([
        { statusCode: 302, headers: { location: "https://a.com/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", { headers: HEADERS });

      expect(captured[0].headers).toEqual(HEADERS);
      expect(captured[1].headers).toBeUndefined();
    });

    it("drops headers when the redirect changes port", async () => {
      resolvePublic();
      const captured = setupCapturingHttp([
        { statusCode: 302, headers: { location: "http://a.com:8443/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", { headers: HEADERS });

      expect(captured[0].headers).toEqual(HEADERS);
      expect(captured[1].headers).toBeUndefined();
    });

    it("drops headers on a cross-host redirect", async () => {
      resolvePublic();
      const captured = setupCapturingHttp([
        { statusCode: 302, headers: { location: "http://b.com/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", { headers: HEADERS });

      expect(captured[0].headers).toEqual(HEADERS);
      expect(captured[1].headers).toBeUndefined();
    });
  });

  describe("request body forwarding", () => {
    function resolvePublic() {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "a.com") cb(null, ["8.8.8.8"]);
          else if (h === "b.com") cb(null, ["1.1.1.1"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
    }

    function setupCapturingWithEnd(
      responses: Array<{ statusCode: number; headers: Record<string, string> }>,
    ) {
      const captured: Array<{
        opts: CapturedRequestOpts;
        endedWith: unknown;
      }> = [];
      let call = 0;
      mocks.mockRequest.mockImplementation((opts: unknown, cb: unknown) => {
        const index = call++;
        const req = {
          on: vi.fn(),
          destroy: vi.fn(),
          end: vi.fn((body?: unknown) => {
            captured.push({
              opts: (opts ?? {}) as CapturedRequestOpts,
              endedWith: body,
            });
            if (typeof cb === "function") {
              const resp =
                responses[index] || responses[responses.length - 1];
              cb({
                statusCode: resp.statusCode,
                headers: resp.headers,
                resume: vi.fn(),
              });
            }
          }),
        };
        return req;
      });
      return captured;
    }

    it("sends the body with an automatic content-length header", async () => {
      resolvePublic();
      const captured = setupCapturingWithEnd([{ statusCode: 200, headers: {} }]);

      await ssrfFetch("http://a.com/feed", {
        method: "POST",
        body: "message=hello",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].opts.method).toBe("POST");
      expect(captured[0].opts.headers).toEqual({
        "content-type": "application/x-www-form-urlencoded",
        "content-length": "13",
      });
      expect(captured[0].endedWith).toBe("message=hello");
    });

    it("never overrides an explicit content-length header", async () => {
      resolvePublic();
      const captured = setupCapturingWithEnd([{ statusCode: 200, headers: {} }]);

      await ssrfFetch("http://a.com/feed", {
        method: "POST",
        body: "abc",
        headers: { "content-length": "999" },
      });

      expect(captured[0].opts.headers?.["content-length"]).toBe("999");
    });

    it("forwards the body to a same-origin redirect", async () => {
      resolvePublic();
      const captured = setupCapturingWithEnd([
        { statusCode: 302, headers: { location: "http://a.com/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", {
        method: "POST",
        body: "message=hello",
      });

      expect(captured).toHaveLength(2);
      expect(captured[0].endedWith).toBe("message=hello");
      expect(captured[1].opts.headers).toEqual({ "content-length": "13" });
      expect(captured[1].endedWith).toBe("message=hello");
    });

    it("drops the body and credentials on a cross-origin redirect", async () => {
      resolvePublic();
      const captured = setupCapturingWithEnd([
        { statusCode: 302, headers: { location: "http://b.com/final" } },
        { statusCode: 200, headers: {} },
      ]);

      await ssrfFetch("http://a.com/start", {
        method: "POST",
        body: "message=hello&access_token=secret",
        headers: { Authorization: "Bearer secret-token" },
      });

      expect(captured).toHaveLength(2);
      expect(captured[0].opts.headers).toEqual({
        Authorization: "Bearer secret-token",
        "content-length": "33",
      });
      expect(captured[0].endedWith).toBe("message=hello&access_token=secret");
      expect(captured[1].opts.headers).toBeUndefined();
      expect(captured[1].endedWith).toBeUndefined();
    });
  });

  describe("response", () => {
    it("returns ok for 200", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(200);
      const result = await ssrfFetch("http://example.com");
      expect(result).toMatchObject({ ok: true, status: 200 });
    });

    it("returns not ok for 404", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(404);
      const result = await ssrfFetch("http://example.com");
      expect(result).toMatchObject({ ok: false, status: 404 });
    });

    it("returns not ok for 500", async () => {
      mocks.mockResolve4.mockImplementation(
        (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
          if (h === "example.com") cb(null, ["8.8.8.8"]);
          else cb(new Error("ENOTFOUND"));
        },
      );
      setupHttpMock(500);
      const result = await ssrfFetch("http://example.com");
      expect(result).toMatchObject({ ok: false, status: 500 });
    });
  });
});

describe("ssrfFetch DNS-rebinding pinning", () => {
  it("connects through the validated IP via a pinned lookup callback", async () => {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "example.com") cb(null, ["93.184.216.34"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
    const captured = setupCapturingHttp();

    const result = await ssrfFetch("http://example.com");
    expect(result.ok).toBe(true);

    expect(captured).toHaveLength(1);
    const opts = captured[0];
    expect(opts.hostname).toBe("example.com");
    expect(typeof opts.lookup).toBe("function");

    const one: { err?: unknown; address?: string; family?: number } = {};
    opts.lookup!("example.com", { family: 0, all: false }, (err, address, family) => {
      one.err = err;
      one.address = typeof address === "string" ? address : undefined;
      one.family = family;
    });
    expect(one.err).toBeNull();
    expect(one.address).toBe("93.184.216.34");
    expect(one.family).toBe(4);

    const all: { err?: unknown; addresses?: Array<{ address: string; family: number }> } = {};
    opts.lookup!("example.com", { family: 0, all: true }, (err, address) => {
      all.err = err;
      if (Array.isArray(address)) {
        all.addresses = address as Array<{ address: string; family: number }>;
      }
    });
    expect(all.err).toBeNull();
    expect(all.addresses).toContainEqual({ address: "93.184.216.34", family: 4 });
  });

  it("does not perform a second DNS resolution for the connection", async () => {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "example.com") cb(null, ["93.184.216.34"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
    const captured = setupCapturingHttp();

    const result = await ssrfFetch("http://example.com");
    expect(result.ok).toBe(true);

    const opts = captured[0];
    expect(typeof opts.lookup).toBe("function");
    opts.lookup!("example.com", { family: 0, all: false }, () => {});

    expect(mocks.mockResolve4).toHaveBeenCalledTimes(1);
    expect(mocks.mockResolve6).toHaveBeenCalledTimes(1);
  });

  it("preserves the original hostname for HTTPS while pinning the socket address", async () => {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "example.com") cb(null, ["93.184.216.34"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
    const captured = setupCapturingHttp();

    const result = await ssrfFetch("https://example.com");
    expect(result.ok).toBe(true);

    const opts = captured[0];
    expect(opts.hostname).toBe("example.com");
    expect(opts.port).toBe(443);
    expect(opts.rejectUnauthorized).not.toBe(false);

    const one: { err?: unknown; address?: string; family?: number } = {};
    opts.lookup!("example.com", { family: 0, all: false }, (err, address, family) => {
      one.err = err;
      one.address = typeof address === "string" ? address : undefined;
      one.family = family;
    });
    expect(one.err).toBeNull();
    expect(one.address).toBe("93.184.216.34");
    expect(one.family).toBe(4);
  });

  it("follows a redirect with an explicit port without failing on the port", async () => {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "a.com") cb(null, ["8.8.8.8"]);
        else if (h === "example.com") cb(null, ["93.184.216.34"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
    const captured = setupCapturingHttp([
      { statusCode: 302, headers: { location: "https://example.com:8443/final" } },
      { statusCode: 200, headers: {} },
    ]);

    const result = await ssrfFetch("http://a.com");
    expect(result.ok).toBe(true);

    expect(captured).toHaveLength(2);
    expect(captured[0].hostname).toBe("a.com");
    expect(captured[1].hostname).toBe("example.com");
    expect(captured[1].port).toBe("8443");

    const one: { err?: unknown; address?: string; family?: number } = {};
    captured[1].lookup!("example.com", { family: 0, all: false }, (err, address, family) => {
      one.err = err;
      one.address = typeof address === "string" ? address : undefined;
      one.family = family;
    });
    expect(one.err).toBeNull();
    expect(one.address).toBe("93.184.216.34");
    expect(one.family).toBe(4);
  });

  it("pins each redirect hop to its own validated address set", async () => {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "a.com") cb(null, ["8.8.8.8"]);
        else if (h === "b.com") cb(null, ["1.1.1.1"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
    const captured = setupCapturingHttp([
      { statusCode: 301, headers: { location: "http://b.com/final" } },
      { statusCode: 200, headers: {} },
    ]);

    const result = await ssrfFetch("http://a.com");
    expect(result.ok).toBe(true);

    expect(captured).toHaveLength(2);
    expect(captured[0].hostname).toBe("a.com");
    expect(captured[1].hostname).toBe("b.com");
    expect(captured[0].lookup).not.toBe(captured[1].lookup);

    const first: { address?: string; family?: number } = {};
    captured[0].lookup!("a.com", { family: 0, all: false }, (_err, address, family) => {
      first.address = typeof address === "string" ? address : undefined;
      first.family = family;
    });
    expect(first.address).toBe("8.8.8.8");
    expect(first.family).toBe(4);

    const second: { address?: string; family?: number } = {};
    captured[1].lookup!("b.com", { family: 0, all: false }, (_err, address, family) => {
      second.address = typeof address === "string" ? address : undefined;
      second.family = family;
    });
    expect(second.address).toBe("1.1.1.1");
    expect(second.family).toBe(4);
  });
});

function setupHttpMockWithBody(
  statusCode: number,
  body: string,
  headers: Record<string, string> = {},
) {
  mocks.mockRequest.mockImplementation(
    (_opts: unknown, cb: unknown) => {
      if (typeof cb !== "function") {
        return { on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
      }
      const fakeResponse = {
        statusCode,
        headers,
        resume: vi.fn(),
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === "data") fn(Buffer.from(body, "utf8"));
          if (event === "end") fn();
          return fakeResponse;
        }),
      };
      const fakeReq = {
        on: vi.fn(),
        end: vi.fn(() => {
          cb(fakeResponse);
        }),
        destroy: vi.fn(),
      };
      return fakeReq;
    },
  );
}

describe("ssrfFetch body capture", () => {
  function resolveExample() {
    mocks.mockResolve4.mockImplementation(
      (h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
        if (h === "example.com") cb(null, ["8.8.8.8"]);
        else cb(new Error("ENOTFOUND"));
      },
    );
  }

  it("returns the response body as text when maxBytes is requested", async () => {
    resolveExample();
    setupHttpMockWithBody(200, JSON.stringify({ hello: "world" }), {
      "content-type": "application/json",
    });

    const result = await ssrfFetch("http://example.com", { maxBytes: 4096 });
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.text).toBe(JSON.stringify({ hello: "world" }));
  });

  it("does not include a text key when maxBytes is not requested", async () => {
    resolveExample();
    setupHttpMockWithBody(200, "ignored body");

    const result = await ssrfFetch("http://example.com");
    expect(result.ok).toBe(true);
    expect("text" in result).toBe(false);
  });

  it("rejects when the response body exceeds maxBytes", async () => {
    resolveExample();
    setupHttpMockWithBody(200, "12345");

    await expect(
      ssrfFetch("http://example.com", { maxBytes: 3 }),
    ).rejects.toThrow(SsrfError);
  });

  it("returns the body even for non-ok status codes", async () => {
    resolveExample();
    setupHttpMockWithBody(404, "Not Found");

    const result = await ssrfFetch("http://example.com", { maxBytes: 4096 });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.text).toBe("Not Found");
  });
});

describe("ssrfFetch redirect hostname allowlist", () => {
  function resolvePublic() {
    mocks.mockResolve4.mockImplementation((h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
      if (h === "jobs.unicef.org") cb(null, ["8.8.8.8"]);
      else if (h === "evil.example") cb(null, ["1.1.1.1"]);
      else cb(new Error("ENOTFOUND"));
    });
  }

  it("allows same-host redirects when hostname allowlist matches", async () => {
    resolvePublic();
    setupRedirectThen(302, "https://jobs.unicef.org/final", 200);
    const result = await ssrfFetch("https://jobs.unicef.org/start", {
      isAllowedHostname: (h: string) => h.toLowerCase() === "jobs.unicef.org",
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
  });

  it("rejects cross-host redirects when hostname allowlist is set", async () => {
    resolvePublic();
    setupRedirectThen(302, "https://evil.example/steal", 200);
    await expect(
      ssrfFetch("https://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h.toLowerCase() === "jobs.unicef.org",
      }),
    ).rejects.toThrow(SsrfError);
    expect(mocks.mockRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects initial URL when hostname allowlist does not match", async () => {
    resolvePublic();
    setupHttpMock(200);
    await expect(
      ssrfFetch("https://evil.example/start", {
        isAllowedHostname: (h: string) => h.toLowerCase() === "jobs.unicef.org",
      }),
    ).rejects.toThrow(SsrfError);
    expect(mocks.mockRequest).not.toHaveBeenCalled();
  });

  it("rejects initial HTTP URL when httpsOnly is set (Node transport)", async () => {
    setupHttpMock(200);
    await expect(
      ssrfFetch("http://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
        httpsOnly: true,
      }),
    ).rejects.toThrow(/https/);
    expect(mocks.mockRequest).not.toHaveBeenCalled();
  });

  it("rejects HTTPS-to-HTTP redirect when httpsOnly is set (Node transport)", async () => {
    mocks.mockResolve4.mockImplementation((h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
      if (h === "jobs.unicef.org") cb(null, ["8.8.8.8"]);
      else cb(new Error("ENOTFOUND"));
    });
    setupRedirectThen(302, "http://jobs.unicef.org/insecure", 200);
    await expect(
      ssrfFetch("https://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
        httpsOnly: true,
      }),
    ).rejects.toThrow(/https/);
    expect(mocks.mockRequest).toHaveBeenCalledTimes(1);
  });

  it("allows same-host HTTPS redirect when httpsOnly is set (Node transport)", async () => {
    mocks.mockResolve4.mockImplementation((h: string, cb: (err: Error | null, addrs?: string[]) => void) => {
      if (h === "jobs.unicef.org") cb(null, ["8.8.8.8"]);
      else cb(new Error("ENOTFOUND"));
    });
    setupRedirectThen(302, "https://jobs.unicef.org/final", 200);
    const result = await ssrfFetch("https://jobs.unicef.org/start", {
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      httpsOnly: true,
    });
    expect(result.ok).toBe(true);
  });
});

describe("ssrfFetch Cloudflare transport", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  it("fails closed when hostname allowlist is missing", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(ssrfFetch("https://jobs.unicef.org/sitemap.xml")).rejects.toThrow(/hostname allowlist/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses global fetch (no node:http lookup) and returns body when maxBytes set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await ssrfFetch("https://jobs.unicef.org/sitemap.xml", {
      maxBytes: 1024,
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      headers: { "user-agent": "JobEthiopiaBot/1.0" },
    });

    expect(result).toEqual({ ok: true, status: 200, text: JSON.stringify({ ok: true }) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://jobs.unicef.org/sitemap.xml");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>)["user-agent"]).toBe("JobEthiopiaBot/1.0");
    expect(mocks.mockRequest).not.toHaveBeenCalled();
  });

  it("enforces exact-host redirect allowlist and blocks cross-host redirect", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://evil.example/next" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      ssrfFetch("https://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
        maxBytes: 100,
      }),
    ).rejects.toThrow(/allowlist/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows same-host redirects manually and preserves same-origin credentials/body", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://jobs.unicef.org/final" } }))
      .mockResolvedValueOnce(new Response("done", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await ssrfFetch("https://jobs.unicef.org/start", {
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      maxBytes: 100,
      headers: { Authorization: "Bearer secret" },
      body: "a=1",
      method: "POST",
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(secondInit.headers).toEqual({ Authorization: "Bearer secret" });
    expect(secondInit.body).toBe("a=1");
  });

  it("strips credentials/body when redirect changes origin even if host is allowlisted", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://jobs.unicef.org:8080/final" } }))
      .mockResolvedValueOnce(new Response("done", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await ssrfFetch("https://jobs.unicef.org/start", {
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      maxBytes: 100,
      headers: { Authorization: "Bearer secret" },
      body: "a=1",
      method: "POST",
    });
    expect(result.ok).toBe(true);
    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(secondInit.headers).toBeUndefined();
    expect(secondInit.body).toBeUndefined();
  });

  it("rejects unsafe scheme redirects", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      ssrfFetch("https://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      }),
    ).rejects.toThrow(SsrfError);
  });

  it("enforces httpsOnly when requested (initial HTTP URL rejected)", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      ssrfFetch("http://graph.facebook.com/me", {
        isAllowedHostname: (h: string) => h === "graph.facebook.com",
        httpsOnly: true,
      }),
    ).rejects.toThrow(/https/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects HTTPS-to-HTTP redirect when httpsOnly is set", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://jobs.unicef.org/insecure" } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      ssrfFetch("https://jobs.unicef.org/start", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
        httpsOnly: true,
      }),
    ).rejects.toThrow(/https/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("allows same-host HTTPS redirect when httpsOnly is set", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://jobs.unicef.org/final" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const result = await ssrfFetch("https://jobs.unicef.org/start", {
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      httpsOnly: true,
      maxBytes: 100,
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("enforces response size limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("1234567890", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      ssrfFetch("https://jobs.unicef.org/big", {
        isAllowedHostname: (h: string) => h === "jobs.unicef.org",
        maxBytes: 5,
      }),
    ).rejects.toThrow(/exceeded/);
  });

  it("returns non-ok for HTTP errors and does not use node request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("nope", { status: 500 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await ssrfFetch("https://jobs.unicef.org/x", {
      isAllowedHostname: (h: string) => h === "jobs.unicef.org",
      maxBytes: 100,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.text).toBe("nope");
    expect(mocks.mockRequest).not.toHaveBeenCalled();
  });
});
