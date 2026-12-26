/**
 * UNFPA (United Nations Population Fund) careers source.
 *
 * This is an observed public Oracle Candidate Experience frontend endpoint used
 * by the official UNFPA careers site. It is NOT a separately documented public
 * integration contract; mapping is based on verified response evidence.
 */
export const UNFPA_SOURCE_HOST = "www.unfpa.org";
export const UNFPA_ORACLE_HOST = "estm.fa.em2.oraclecloud.com";
export const UNFPA_SITE_NUMBER = "CX_2003";

export const UNFPA_CAREERS_URL =
  "https://estm.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2003";

export const UNFPA_LISTING_ENDPOINT =
  "https://estm.fa.em2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions";

export const UNFPA_DETAIL_ENDPOINT =
  "https://estm.fa.em2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails";

export const UNFPA_APPROVED_WEBSITE_HOSTS = [UNFPA_SOURCE_HOST] as const;
export const UNFPA_APPROVED_REQUEST_HOSTS = [
  UNFPA_ORACLE_HOST,
] as const;

function exactHostMatch(host: string, allowed: string): boolean {
  return host.toLowerCase() === allowed.toLowerCase();
}

export function isAllowedUnfpaHost(host: string): boolean {
  return UNFPA_APPROVED_WEBSITE_HOSTS.some((allowed) => exactHostMatch(host, allowed));
}

export function isAllowedUnfpaRequestHost(host: string): boolean {
  return UNFPA_APPROVED_REQUEST_HOSTS.some((allowed) => exactHostMatch(host, allowed));
}

export function getAutomatedUnfpaWebsiteUrls(): string[] {
  return [`https://${UNFPA_SOURCE_HOST}`];
}
