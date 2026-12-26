import { describe, expect, it } from "vitest";
import {
  evaluateRobots,
  parseRobotsTxt,
  pathMatchesRule,
  robotsStatusDecision,
} from "../unicefRobots";

const actualUnicefRobots = `# unicef Careers Robots Txt

User-agent: bedrockbot
Disallow: /

User-agent: *
Disallow: /v1/candidate_details
Disallow: /me/
Disallow: /api/
Disallow: /pages/*/blocks/
Disallow: /jobs/search?query=
Disallow: /jobs/search?*&query=

Crawl-delay: 5

Sitemap: https://jobs.unicef.org/sitemap.xml
`;

describe("unicefRobots parser/evaluator", () => {
  it("represents actual UNICEF robots policy: sitemap and job detail allowed, disallowed paths blocked", () => {
    const robots = parseRobotsTxt(actualUnicefRobots);
    const sitemap = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/sitemap.xml");
    expect(sitemap.allowed).toBe(true);
    expect(sitemap.crawlDelaySeconds).toBe(5);
    expect(sitemap.matchedUserAgents).toContain("*");

    const detail = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/jobs/senior-consultant-12345");
    expect(detail.allowed).toBe(true);

    const disallowed = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/api/foo");
    expect(disallowed.allowed).toBe(false);

    const blockedSearch = evaluateRobots(
      robots,
      "JobEthiopiaBot",
      "https://jobs.unicef.org/jobs/search?query=engineer",
    );
    expect(blockedSearch.allowed).toBe(false);
  });

  it("matches specific user-agent group over wildcard and honors its rules", () => {
    const robots = parseRobotsTxt(actualUnicefRobots);
    const bedrock = evaluateRobots(robots, "bedrockbot", "https://jobs.unicef.org/jobs/senior-consultant-12345");
    expect(bedrock.allowed).toBe(false);
    expect(bedrock.matchedUserAgents).toEqual(["bedrockbot"]);
  });

  it("supports wildcard fallback when no specific group matches", () => {
    const robots = parseRobotsTxt(`User-agent: googlebot\nDisallow: /private\n\nUser-agent: *\nDisallow: /blocked\n`);
    const other = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/blocked/page");
    expect(other.allowed).toBe(false);
    const allowed = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/jobs/ok");
    expect(allowed.allowed).toBe(true);
  });

  it("combines multiple matching groups for the same product token", () => {
    const robots = parseRobotsTxt(`
User-agent: JobEthiopiaBot
Disallow: /a

User-agent: JobEthiopiaBot
Disallow: /b
`);
    expect(evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/a/x").allowed).toBe(false);
    expect(evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/b/x").allowed).toBe(false);
    expect(evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/c/x").allowed).toBe(true);
  });

  it("uses longest-match precedence and allow wins on equal-length tie", () => {
    const robots = parseRobotsTxt(`
User-agent: *
Disallow: /jobs/
Allow: /jobs/public
`);
    expect(evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/jobs/public/x").allowed).toBe(true);
    expect(evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/jobs/private/x").allowed).toBe(false);

    const tie = parseRobotsTxt(`
User-agent: *
Disallow: /path
Allow: /path
`);
    expect(evaluateRobots(tie, "JobEthiopiaBot", "https://jobs.unicef.org/path").allowed).toBe(true);
  });

  it("supports wildcard and end-anchor path matching", () => {
    expect(pathMatchesRule("/jobs/search?query=", "/jobs/search?query=abc")).toBe(true);
    expect(pathMatchesRule("/jobs/search?*&query=", "/jobs/search?foo=1&query=abc")).toBe(true);
    expect(pathMatchesRule("/*.php$", "/index.php")).toBe(true);
    expect(pathMatchesRule("/*.php$", "/index.php?x=1")).toBe(false);
  });

  it("handles crawl-delay parsing and conservative max across matching groups", () => {
    const robots = parseRobotsTxt(`
User-agent: JobEthiopiaBot
Crawl-delay: 2
Disallow:

User-agent: JobEthiopiaBot
Crawl-delay: 9
Disallow:
`);
    const d = evaluateRobots(robots, "JobEthiopiaBot", "https://jobs.unicef.org/jobs/ok");
    expect(d.crawlDelaySeconds).toBe(9);
  });

  it("maps robots status to RFC 9309 policy decisions", () => {
    expect(robotsStatusDecision(200)).toBe("parse");
    expect(robotsStatusDecision(404)).toBe("allow"); // missing robots => unrestricted
    expect(robotsStatusDecision(410)).toBe("allow");
    expect(robotsStatusDecision(401)).toBe("deny");
    expect(robotsStatusDecision(403)).toBe("deny");
    expect(robotsStatusDecision(429)).toBe("deny"); // ambiguous/rate-limited: fail closed
    expect(robotsStatusDecision(408)).toBe("deny");
    expect(robotsStatusDecision(500)).toBe("deny");
    expect(robotsStatusDecision(503)).toBe("deny");
  });
});
