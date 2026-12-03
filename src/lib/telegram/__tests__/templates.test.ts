import { describe, it, expect, afterEach, vi } from "vitest";
import {
  buildCategoryHashtags,
  buildTelegramJobMessage,
  buildTelegramPublicationText,
  escapeTelegramHtml,
  formatTelegramEmploymentType,
  jobPublicUrl,
  plainText,
  renderTelegramMessage,
  sanitizeTelegramContent,
  stripTelegramContactDetails,
  telegramBannerUrl,
  type TelegramJobInput,
} from "../templates";

const JOB: TelegramJobInput = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "First Officer",
  description: "Operate our fleet safely.",
  organizationName: "Ethiopian Airlines",
  categoryName: "Aviation",
  locationName: "Addis Ababa",
  employmentType: "FULL_TIME",
  deadline: new Date("2026-07-01T00:00:00.000Z"),
  applicantEligibility: "ETHIOPIAN_APPLICANTS_CONFIRMED",
  experienceMin: 3,
  experienceMax: 5,
  educationRequirements: "Valid ATPL and Class 1 medical certificate.",
  requirements: "1,500 flight hours and strong safety awareness.",
};

const JOB_URL = `https://jobethiopia.et/jobs/${JOB.id}`;
const BANNER_URL =
  "https://jobethiopia.et/telegram/jobethiopia-telegram-banner.png";

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectBalancedHtml(caption: string) {
  const tagPattern = /<(\/?)([a-z][a-z0-9]*)(?:\s[^>]*)?>/gi;
  const stack: string[] = [];
  for (const match of caption.matchAll(tagPattern)) {
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    if (closing) {
      expect(stack.pop()).toBe(name);
    } else {
      stack.push(name);
    }
  }
  expect(stack).toEqual([]);
  expect(caption).not.toMatch(/<[^>]*$/);
  expect(caption).not.toMatch(/&[a-zA-Z#0-9]*$/);
}

describe("escapeTelegramHtml", () => {
  it("escapes every HTML-significant character", () => {
    expect(escapeTelegramHtml(`<b>"A & B" 'x'</b>`)).toBe(
      "&lt;b&gt;&quot;A &amp; B&quot; &#39;x&#39;&lt;/b&gt;",
    );
  });
});

describe("plainText", () => {
  it("strips markup, scripts and styles and decodes entities", () => {
    expect(
      plainText(
        "<script>alert(1)</script><style>.x{}</style><p>Hello&nbsp;<strong>world</strong> &amp; friends</p>",
      ),
    ).toBe("Hello world & friends");
  });

  it("preserves paragraph and line boundaries", () => {
    expect(
      plainText(
        "<p>First paragraph.</p><p>Second<br>line.</p><ul><li>Bullet one</li><li>Bullet two</li></ul>",
      ),
    ).toBe("First paragraph.\n\nSecond\nline.\n\n• Bullet one\n\n• Bullet two");
  });
});

describe("sanitization", () => {
  it("preserves substantive details while removing embedded instructions", () => {
    const sanitized = sanitizeTelegramContent(
      "<p>Minimum 3 years of accounting experience. Apply by sending your CV to hr@example.com. A degree in Accounting is required. Visit www.example.com to apply.</p>",
    );

    expect(sanitized).toContain("Minimum 3 years of accounting experience.");
    expect(sanitized).toContain("A degree in Accounting is required.");
    expect(sanitized).not.toContain("hr@example.com");
    expect(sanitized).not.toContain("Apply by");
    expect(sanitized).not.toContain("www.");
  });

  it("keeps substantive clauses that share a sentence with an instruction", () => {
    expect(
      sanitizeTelegramContent(
        "Minimum 3 years experience, apply via email. Bachelor's degree required; send your CV to jobs@example.com.",
      ),
    ).toBe(
      "Minimum 3 years experience, Bachelor's degree required;",
    );
  });

  it("preserves paragraph boundaries", () => {
    expect(
      sanitizeTelegramContent(
        "<p>First requirement.</p><p>Second requirement.</p>",
      ),
    ).toBe("First requirement.\n\nSecond requirement.");
  });

  it("strips emails, phone numbers and www links from raw text", () => {
    expect(
      stripTelegramContactDetails(
        "Email hr@example.com or call +251-911-123-456 / 0911 123 456. See www.example.com/apply or https://example.com.",
      ),
    ).not.toMatch(/@|\+251|0911|www\.|https?:\/\//);
  });
});

describe("category hashtags", () => {
  it("builds hashtags from actual category names", () => {
    expect(buildCategoryHashtags(["Finance & Economics"])).toEqual([
      "#FinanceEconomics",
    ]);
  });

  it("supports multiple categories and removes punctuation safely", () => {
    expect(
      buildCategoryHashtags(["Admin / Clerical", "IT & Software!"]),
    ).toEqual(["#AdminClerical", "#ITSoftware"]);
  });

  it("avoids duplicate hashtags case-insensitively", () => {
    expect(
      buildCategoryHashtags([
        "Finance & Economics",
        "finance-economics",
        "Accounting",
      ]),
    ).toEqual(["#FinanceEconomics", "#Accounting"]);
  });

  it("omits hashtags when no category is available", () => {
    expect(buildCategoryHashtags([])).toEqual([]);
    expect(buildCategoryHashtags(["   ", "---"])).toEqual([]);
  });
});

describe("telegram job captions", () => {
  it("builds the approved structured caption order", () => {
    const message = buildTelegramJobMessage(JOB);

    const expectedOrder = [
      "JOB VACANCY",
      "First Officer",
      "Ethiopian Airlines",
      "#Aviation",
      "Location:</b> Addis Ababa",
      "Deadline:</b> 1 Jul 2026",
      "Employment Type:</b> Full-time",
      "Experience:</b> 3 - 5 years",
      "Education:</b> Valid ATPL and Class 1 medical certificate.",
      "Requirements:</b> 1,500 flight hours and strong safety awareness.",
      "Summary:</b> Operate our fleet safely.",
    ];

    let previous = -1;
    for (const fragment of expectedOrder) {
      const index = message.indexOf(fragment);
      expect(index, `missing or out of order: ${fragment}`).toBeGreaterThan(
        previous,
      );
      previous = index;
    }

    expect(message).not.toContain("Eligibility");
    expect(message).not.toContain("View job and apply");
    expect(message).not.toContain(JOB_URL);
    expect(message).not.toContain("APPLY NOW");
  });

  it("omits missing optional fields without misleading eligibility text", () => {
    const message = buildTelegramJobMessage({
      id: JOB.id,
      title: "Cleaner",
      applicantEligibility: "NOT_STATED",
      organizationName: "Acme",
    });

    expect(message).toContain("<b>Cleaner</b>");
    expect(message).toContain("Employer:</b> Acme");
    expect(message).not.toContain("Category");
    expect(message).not.toContain("#");
    expect(message).not.toContain("Location:");
    expect(message).not.toContain("Deadline:");
    expect(message).not.toContain("Employment Type:");
    expect(message).not.toContain("Experience:");
    expect(message).not.toContain("Education:");
    expect(message).not.toContain("Requirements:");
    expect(message).not.toContain("Summary:");
    expect(message).not.toContain("Eligibility");
    expect(message).not.toContain("Not stated");
  });

  it("escapes HTML in every vacancy field", () => {
    const text = buildTelegramPublicationText({
      ...JOB,
      title: "<b>First</b>",
      organizationName: "A & B",
      categoryName: "<Admin>",
      locationName: "Addis & Ababa",
      requirements: "Use <script>alert(1)</script> carefully",
      educationRequirements: "Degree < MSc",
    });
    const rendered = renderTelegramMessage(text);

    expect(rendered).toContain("<b>&lt;b&gt;First&lt;/b&gt;</b>");
    expect(rendered).toContain("A &amp; B");
    expect(rendered).toContain("#Admin");
    expect(rendered).toContain("Addis &amp; Ababa");
    expect(rendered).not.toContain("<script>");
    expect(rendered).toContain("Use carefully");
    expect(rendered).toContain("Degree &lt; MSc");
    expectBalancedHtml(rendered);
  });

  it("excludes employer emails, phone numbers, URLs and application instructions", () => {
    const message = buildTelegramJobMessage({
      ...JOB,
      description:
        "Operate our fleet safely. Apply by emailing hr@airline.example or call +251 911 123 456.",
      requirements:
        "Valid ATPL required. How to apply: send your CV to jobs@airline.example. Minimum 1,500 flight hours. Visit https://airline.example/apply to submit your application.",
      educationRequirements:
        "Class 1 medical certificate. Interested applicants should call 0911 123 456.",
    });

    expect(message).toContain("Valid ATPL required.");
    expect(message).toContain("Minimum 1,500 flight hours.");
    expect(message).toContain("Class 1 medical certificate.");
    expect(message).toContain("Operate our fleet safely.");
    expect(message).not.toContain("hr@airline.example");
    expect(message).not.toContain("jobs@airline.example");
    expect(message).not.toContain("+251 911 123 456");
    expect(message).not.toContain("0911 123 456");
    expect(message).not.toContain("How to apply");
    expect(message).not.toContain("send your CV");
    expect(message).not.toContain("submit your application");
    expect(message).not.toContain("airline.example/apply");
  });

  it("formats experience when only bounds are available", () => {
    expect(
      buildTelegramPublicationText({ ...JOB, experienceMin: 3, experienceMax: 3 })
        .experience,
    ).toBe("3 years");
    expect(
      buildTelegramPublicationText({ ...JOB, experienceMin: 3, experienceMax: null })
        .experience,
    ).toBe("3+ years");
    expect(
      buildTelegramPublicationText({ ...JOB, experienceMin: null, experienceMax: 5 })
        .experience,
    ).toBe("Up to 5 years");
  });

  it("formats employment types readably without changing stored values", () => {
    const cases: Array<[string, string]> = [
      ["FULL_TIME", "Full-time"],
      ["PART_TIME", "Part-time"],
      ["CONTRACT", "Contract"],
      ["TEMPORARY", "Temporary"],
      ["INTERNSHIP", "Internship"],
      ["VOLUNTEER", "Volunteer"],
      ["FREELANCE", "Freelance"],
      ["OTHER", "Other"],
    ];

    for (const [value, label] of cases) {
      expect(formatTelegramEmploymentType(value)).toBe(label);
      expect(
        buildTelegramPublicationText({ ...JOB, employmentType: value })
          .employmentType,
      ).toBe(label);
    }

    expect(JOB.employmentType).toBe("FULL_TIME");
    expect(buildTelegramJobMessage(JOB)).toContain(
      "Employment Type:</b> Full-time",
    );
    expect(buildTelegramJobMessage(JOB)).not.toContain("FULL TIME");
  });

  it("truncates the summary on a complete word boundary", () => {
    const message = buildTelegramJobMessage({
      ...JOB,
      description: "permanent ".repeat(40).trim(),
    });
    const summaryLine = message
      .split("\n\n")
      .find((line) => line.startsWith("📝"));
    expect(summaryLine).toBeDefined();

    const summary = summaryLine!.replace(/^.*?<\/b>\s*/, "");
    expect(summary.endsWith("...")).toBe(true);
    expect(summary.slice(0, -3).endsWith("permanent")).toBe(true);
    expect(summary).not.toMatch(/permane\.\.\.$/);
    expect(message.length).toBeLessThanOrEqual(1024);
  });

  it("prefers a complete sentence boundary when one is near the limit", () => {
    const firstSentence =
      "We are hiring an experienced permanent employee for our growing Addis Ababa operations team with fleet and safety duties.";
    const message = buildTelegramJobMessage({
      ...JOB,
      description: `${firstSentence} Additional responsibilities are described in the full vacancy.`,
    });
    const summaryLine = message
      .split("\n\n")
      .find((line) => line.startsWith("📝"));
    const summary = summaryLine!.replace(/^.*?<\/b>\s*/, "");

    expect(summary.length).toBeLessThanOrEqual(180);
    expect(summary).toBe(`${firstSentence}...`);
  });

  it("keeps long captions within the limit and valid HTML", () => {
    const message = buildTelegramJobMessage({
      ...JOB,
      title: "T".repeat(400),
      organizationName: "E".repeat(400),
      locationName: "L".repeat(400),
      categoryName: "Finance & Economics",
      categories: Array.from({ length: 20 }, (_, index) => `Category ${index}`),
      requirements: "R".repeat(3_000),
      educationRequirements: "D".repeat(3_000),
      description: "S".repeat(3_000),
    });

    expect(message.length).toBeLessThanOrEqual(1024);
    expect(message).toContain("JOB VACANCY");
    expectBalancedHtml(message);
  });

  it.each([
    ["title", { title: "T".repeat(3_000) }],
    ["description", { description: "D".repeat(3_000) }],
    ["requirements", { requirements: "R".repeat(3_000) }],
    ["location", { locationName: "L".repeat(3_000) }],
    ["employer", { organizationName: "E".repeat(3_000) }],
  ] satisfies Array<[string, Partial<TelegramJobInput>]>)(
    "keeps a long %s within the caption limit and valid HTML",
    (_label, override) => {
      const message = buildTelegramJobMessage({ ...JOB, ...override });

      expect(message.length).toBeLessThanOrEqual(1024);
      expectBalancedHtml(message);
    },
  );

  it("builds the canonical public URL from the job id", () => {
    vi.stubEnv("APP_BASE_URL", "https://preview.example.com/");
    expect(jobPublicUrl("job-1")).toBe(
      "https://jobethiopia.et/jobs/job-1",
    );
  });

  it("always uses the canonical banner URL in production publications", () => {
    vi.stubEnv("APP_BASE_URL", "https://preview.example.com/");
    expect(telegramBannerUrl()).toBe(BANNER_URL);

    vi.stubEnv("APP_BASE_URL", "http://localhost:3000");
    expect(telegramBannerUrl()).toBe(BANNER_URL);

    vi.stubEnv("APP_BASE_URL", "");
    expect(telegramBannerUrl()).toBe(BANNER_URL);
  });
});
