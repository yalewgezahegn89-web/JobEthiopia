/**
 * UNICEF careers source (jobs.unicef.org).
 *
 * Uses the public sitemap (urlset) for discovery and per-vacancy detail pages
 * that expose schema.org JobPosting JSON-LD. No disallowed search/API routes.
 */
export const UNICEF_SOURCE_HOST = "jobs.unicef.org";
export const UNICEF_BASE_URL = "https://jobs.unicef.org";
export const UNICEF_SITEMAP_URL = "https://jobs.unicef.org/sitemap.xml";
export const UNICEF_CRAWL_DELAY_SECONDS = 5;

function exactHostMatch(host: string, allowed: string): boolean {
  return host.toLowerCase() === allowed.toLowerCase();
}

export function isAllowedUnicefHost(host: string): boolean {
  return exactHostMatch(host, UNICEF_SOURCE_HOST);
}

export function isAllowedUnicefRequestHost(host: string): boolean {
  return exactHostMatch(host, UNICEF_SOURCE_HOST);
}

export function getAutomatedUnicefWebsiteUrls(): string[] {
  return [UNICEF_BASE_URL];
}
