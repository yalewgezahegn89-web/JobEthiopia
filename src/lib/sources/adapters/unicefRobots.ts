/**
 * Minimal robots.txt handling for UNICEF crawling (RFC 9309-oriented).
 * Isolated to UNICEF adapter use.
 */

export type RobotsRule = { type: "allow" | "disallow"; path: string };

export type RobotsGroup = {
  userAgents: string[];
  rules: RobotsRule[];
  crawlDelaySeconds: number | null;
};

export type ParsedRobots = {
  groups: RobotsGroup[];
};

export type RobotsDecision = {
  allowed: boolean;
  crawlDelaySeconds: number | null;
  matchedUserAgents: string[];
  reason: string;
};

const MAX_ROBOTS_BYTES = 256 * 1024;

export function getMaxRobotsBytes(): number {
  return MAX_ROBOTS_BYTES;
}

function stripComment(line: string): string {
  const hash = line.indexOf("#");
  return (hash === -1 ? line : line.slice(0, hash)).trim();
}

function normalizeAgentToken(value: string): string {
  return value.trim().toLowerCase();
}

function parseCrawlDelay(value: string): number | null {
  const n = Number(value.trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export function parseRobotsTxt(text: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let seenDirectiveInCurrent = false;

  const flush = () => {
    if (current && current.userAgents.length > 0) {
      groups.push(current);
    }
    current = null;
    seenDirectiveInCurrent = false;
  };

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripComment(rawLine);
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      const agent = normalizeAgentToken(value);
      if (!agent) continue;
      // RFC 9309: consecutive user-agent lines form one group. A user-agent
      // line after non-user-agent directives starts a new group.
      if (!current || seenDirectiveInCurrent) {
        flush();
        current = { userAgents: [agent], rules: [], crawlDelaySeconds: null };
        seenDirectiveInCurrent = false;
      } else {
        current.userAgents.push(agent);
      }
      continue;
    }

    if (!current) {
      // Ignore directives outside a group.
      continue;
    }

    if (field === "allow" || field === "disallow") {
      seenDirectiveInCurrent = true;
      // Empty disallow means allow everything (RFC 9309). Empty allow is meaningless.
      if (value === "") {
        continue;
      }
      current.rules.push({ type: field, path: value });
      continue;
    }

    if (field === "crawl-delay") {
      seenDirectiveInCurrent = true;
      const delay = parseCrawlDelay(value);
      if (delay !== null) {
        current.crawlDelaySeconds = delay;
      }
      continue;
    }

    // Unknown fields are ignored but count as group content (so a following
    // user-agent line starts a new group per RFC 9309 grouping rules).
    seenDirectiveInCurrent = true;
  }

  flush();
  return { groups };
}

function agentMatches(groupAgent: string, productToken: string): boolean {
  const agent = normalizeAgentToken(groupAgent);
  const token = normalizeAgentToken(productToken);
  if (!agent || !token) return false;
  if (agent === "*") return true;
  // RFC 9309: crawlers must match groups for their product token.
  // Accept case-insensitive exact match or prefix match (versioned tokens).
  return token === agent || token.startsWith(agent) || agent.startsWith(token);
}

function decodePathForMatch(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

export function pathMatchesRule(rulePath: string, requestPathWithQuery: string): boolean {
  const pattern = rulePath;
  const target = requestPathWithQuery;
  if (pattern === "") return false;

  const hasEndAnchor = pattern.endsWith("$");
  const rawPattern = hasEndAnchor ? pattern.slice(0, -1) : pattern;
  const decodedPattern = decodePathForMatch(rawPattern);
  const decodedTarget = decodePathForMatch(target);

  // Convert robots wildcard pattern to regex: escape regex chars, then * => .*
  const toRegex = (p: string) =>
    new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + (hasEndAnchor ? "$" : ""));

  if (toRegex(decodedPattern).test(decodedTarget)) return true;
  return toRegex(rawPattern).test(target);
}

function ruleSpecificity(rule: RobotsRule): number {
  // Length of path value excluding the $ anchor, per RFC 9309.
  const p = rule.path.endsWith("$") ? rule.path.slice(0, -1) : rule.path;
  return p.length;
}

export function evaluateRobots(
  robots: ParsedRobots,
  productToken: string,
  url: string,
): RobotsDecision {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      allowed: false,
      crawlDelaySeconds: null,
      matchedUserAgents: [],
      reason: "invalid_url",
    };
  }

  const pathWithQuery = parsedUrl.pathname + (parsedUrl.search || "");

  // RFC 9309: use groups matching the specific product token; only fall back
  // to wildcard (*) groups when no specific group matches.
  const specificMatches: RobotsGroup[] = [];
  const wildcardMatches: RobotsGroup[] = [];
  for (const group of robots.groups) {
    const matchesSpecific = group.userAgents.some(
      (ua) => ua !== "*" && agentMatches(ua, productToken),
    );
    const matchesWildcard = group.userAgents.some((ua) => ua === "*");
    if (matchesSpecific) specificMatches.push(group);
    else if (matchesWildcard) wildcardMatches.push(group);
  }

  const matching = specificMatches.length > 0 ? specificMatches : wildcardMatches;
  const matchedUserAgents = matching.flatMap((g) => g.userAgents);

  if (matching.length === 0) {
    return {
      allowed: true,
      crawlDelaySeconds: null,
      matchedUserAgents: [],
      reason: "no_matching_group",
    };
  }

  // Combine rules from all matching groups.
  const rules = matching.flatMap((g) => g.rules);
  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!pathMatchesRule(rule.path, pathWithQuery)) continue;
    if (!best) {
      best = rule;
      continue;
    }
    const a = ruleSpecificity(rule);
    const b = ruleSpecificity(best);
    if (a > b) {
      best = rule;
    } else if (a === b) {
      // Tie: least restrictive (allow) wins (RFC 9309).
      if (rule.type === "allow" && best.type === "disallow") {
        best = rule;
      }
    }
  }

  // Crawl-delay: take the maximum among matching groups (conservative).
  let crawlDelaySeconds: number | null = null;
  for (const group of matching) {
    if (group.crawlDelaySeconds == null) continue;
    if (crawlDelaySeconds == null || group.crawlDelaySeconds > crawlDelaySeconds) {
      crawlDelaySeconds = group.crawlDelaySeconds;
    }
  }

  if (!best) {
    return {
      allowed: true,
      crawlDelaySeconds,
      matchedUserAgents,
      reason: "no_matching_rule",
    };
  }

  return {
    allowed: best.type === "allow",
    crawlDelaySeconds,
    matchedUserAgents,
    reason: `${best.type}:${best.path}`,
  };
}

export function robotsStatusDecision(status: number): "parse" | "allow" | "deny" {
  if (status >= 200 && status < 300) return "parse";
  if (status === 401 || status === 403) return "deny";
  if (status === 404 || status === 410) return "allow";
  // 429/408 are ambiguous availability/rate signals; fail closed for safety.
  if (status === 408 || status === 429) return "deny";
  if (status >= 400 && status < 500) return "allow"; // RFC 9309: other 4xx => unrestricted
  // 5xx and anything else unexpected => fail closed
  return "deny";
}
