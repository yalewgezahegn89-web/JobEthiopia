import {
  buildPublicJobUrl,
  PUBLIC_SITE_ORIGIN,
} from "@/lib/jobs/publicJobUrl";
import type { ApplicantEligibility } from "@/lib/jobs/applicantEligibility";

/**
 * English-only structured text for Telegram rendering.
 *
 * Job content comes from the official English vacancy and is never translated
 * or rewritten. The website UI keeps its Amharic and Afaan Oromo localization.
 */
export interface PublicationText {
  title: string;
  organizationName: string;
  categories: string[];
  categoryHashtags: string[];
  locationName: string | null;
  deadline: string | null;
  employmentType: string | null;
  experience: string | null;
  education: string | null;
  requirements: string | null;
  description: string;
  url: string;
}

export interface TelegramJobInput {
  id: string;
  title: string;
  description?: string | null;
  organizationName?: string | null;
  employerName?: string | null;
  categoryName?: string | null;
  categories?: ReadonlyArray<string> | null;
  locationName?: string | null;
  employmentType?: string | null;
  deadline?: Date | null;
  applicantEligibility: ApplicantEligibility;
  experience?: string | null;
  experienceMin?: number | null;
  experienceMax?: number | null;
  education?: string | null;
  educationRequirements?: string | null;
  requirements?: string | null;
}

const TELEGRAM_BANNER_PATH = "/telegram/jobethiopia-telegram-banner.png";
const MAX_CAPTION_CHARS = 1024;

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const PHONE_PATTERNS = [
  /(?:\+|00)\s?\d{1,3}(?:[\s().-]?\d){7,12}/g,
  /\b\(?0\d{2}\)?(?:[\s.-]?\d){7}\b/g,
  /\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b/g,
];

/**
 * Application instructions are removed per sentence/segment, not per block, so
 * substantive vacancy details that share a paragraph are preserved.
 */
const APPLICATION_INSTRUCTION_PATTERNS = [
  /\bhow\s+to\s+apply\b/i,
  /^\s*to\s+apply\b/i,
  /^\s*before\s+you\s+apply\b/i,
  /\bapplication\s+(?:instructions?|process|procedure|guidelines?|method|submission)\b/i,
  /\bapply\s+(?:via|by|through|online|at|using|with|here|now|in\s+person|directly)\b/i,
  /\bvisit\b.*\bto\s+apply\b/i,
  /\b(?:please|kindly)\s+(?:apply|send|submit|email|e-mail)\b/i,
  /\b(?:submit|send|email|e-mail|mail|bring|deliver|forward|upload)\s+(?:your\s+|the\s+)?(?:application|applications|cv|resume|credentials)\b/i,
  /\b(?:submit|send|email|e-mail|mail|forward)\s+(?:it|them)\s+to\b/i,
  /\b(?:email|e-mail|mail)\b[^.!?]*@/i,
  /\bapplications?\s+(?:are|is)\s+(?:invited|accepted|welcome)\b/i,
  /\binterested\s+(?:and\s+)?(?:qualified\s+)?(?:candidates|applicants|individuals)\b/i,
  /\b(?:interested|qualified)\s+(?:applicants|candidates|individuals)\b/i,
  /\bqualified\s+(?:candidates|applicants|individuals)\s+(?:should|must|are\s+(?:invited|requested|encouraged))\b/i,
  /\bonly\s+(?:shortlisted|selected|successful)\s+(?:candidates|applicants)\b/i,
  /\b(?:shortlisted|selected)\s+(?:applicants|candidates)\b/i,
  /\bfor\s+(?:further|more)\s+(?:information|details|inquiries|enquiries)\b/i,
  /\bcontact\s+(?:us|hr|human\s+resources|the\s+(?:employer|organization|office))\b/i,
  /\b(?:call|phone|telephone|text|whatsapp)\s+(?:us|hr|human\s+resources|\+?\d)/i,
  /\bemail\s+(?:your|us|applications?)\b/i,
  /\b(?:email|e-mail)\s+(?:subject|subject\s+line)\b/i,
  /\bsubject\s+line\b/i,
  /\bapplications?\s+(?:should|must|can)\s+be\s+(?:sent|submitted|emailed|delivered)\b/i,
  /\b(?:application|cv|resume)s?\s+(?:should|must)\s+be\s+(?:sent|submitted|emailed|delivered)\b/i,
  /\bapply\s+now\b/i,
];

export function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) =>
      decodeCodePoint(Number(code)),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) =>
      decodeCodePoint(Number.parseInt(code, 16)),
    );
}

/**
 * Converts vacancy HTML to plain text while keeping paragraph and line
 * boundaries. Block-level closing tags become blank-line paragraph breaks and
 * `<br>` becomes a single newline.
 */
export function plainText(value: string): string {
  const text = value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(
      /<\/(?:p|div|li|ul|ol|h[1-6]|tr|td|th|section|article|blockquote|table)\s*>/gi,
      "\n\n",
    )
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Removes employer contact details from text intended for the public post. */
export function stripTelegramContactDetails(value: string): string {
  let text = value;
  for (const pattern of PHONE_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  text = text.replace(EMAIL_PATTERN, " ");
  text = text.replace(URL_PATTERN, " ");

  return text
    .replace(/[^\S\n]+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/([,;:])\s*([,.;:!?])/g, "$2")
    .replace(/\(\s*\)/g, "")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
}

function isApplicationInstruction(value: string): boolean {
  return APPLICATION_INSTRUCTION_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Splits a line into removable instruction segments while keeping substantive
 * clauses together. Handles sentence terminators, semicolons, bullet markers
 * and imperative clauses introduced after a comma.
 */
function splitInstructionSegments(line: string): string[] {
  return line
    .split(/(?<=[.!?;])\s+/)
    .flatMap((segment) =>
      segment.split(
        /(?<=,)\s+(?=(?:and\s+)?(?:apply|submit|send|email|e-mail|contact|call|visit|please|kindly)\b)/i,
      ),
    )
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function sanitizeSegment(segment: string): string {
  if (isApplicationInstruction(segment)) return "";

  const stripped = stripTelegramContactDetails(segment);
  if (!stripped || isApplicationInstruction(stripped)) return "";
  return stripped;
}

function sanitizeLine(line: string): string {
  const withoutBullet = line.replace(/^\s*[•·*\-]\s*/, "").trim();
  if (!withoutBullet) return "";

  return splitInstructionSegments(withoutBullet)
    .map(sanitizeSegment)
    .filter(Boolean)
    .join(" ");
}

/**
 * Keeps substantive vacancy content and drops application instructions,
 * employer email addresses, phone numbers and third-party application links.
 * Paragraph boundaries are preserved.
 */
export function sanitizeTelegramContent(
  value: string | null | undefined,
): string {
  if (!value) return "";

  return plainText(value)
    .split(/\n{2,}/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map(sanitizeLine)
        .filter(Boolean)
        .join("\n"),
    )
    .filter(Boolean)
    .join("\n\n");
}

function cleanText(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/g, " ").trim();
}

function cleanBlock(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatDeadline(deadline: Date | null): string | null {
  if (!deadline) return null;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeZone: "Africa/Addis_Ababa",
    }).format(deadline);
  } catch {
    return deadline.toISOString().slice(0, 10);
  }
}

function formatExperience(
  min: number | null,
  max: number | null,
): string | null {
  if (min == null && max == null) return null;
  if (min != null && max != null) {
    return min === max ? `${min} years` : `${min} - ${max} years`;
  }
  if (min != null) return `${min}+ years`;
  return `Up to ${max} years`;
}

const EMPLOYMENT_TYPE_LABELS: Record<string, string> = {
  FULL_TIME: "Full-time",
  PART_TIME: "Part-time",
  CONTRACT: "Contract",
  TEMPORARY: "Temporary",
  INTERNSHIP: "Internship",
  VOLUNTEER: "Volunteer",
  FREELANCE: "Freelance",
  OTHER: "Other",
};

/**
 * Readable Telegram label for an employment type. The stored enum value is
 * never changed; only its presentation is formatted.
 */
export function formatTelegramEmploymentType(value: string): string {
  const key = value.trim().toUpperCase();
  const known = EMPLOYMENT_TYPE_LABELS[key];
  if (known) return known;

  const words = value
    .trim()
    .toLowerCase()
    .split(/[_\s-]+/)
    .filter(Boolean);
  if (words.length === 0) return "";

  return words
    .map((word, index) =>
      index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word,
    )
    .join("-");
}

function uniqueNonEmpty(values: ReadonlyArray<string | null | undefined>) {
  return [
    ...new Set(
      values
        .map((value) => cleanText(value))
        .filter((value): value is string => value.length > 0),
    ),
  ];
}

/**
 * Builds Telegram hashtags from real category names.
 *
 * Example: `Finance & Economics` becomes `#FinanceEconomics`. Hashtags are
 * deduplicated case-insensitively and skipped when a name has no letters or
 * digits.
 */
export function buildCategoryHashtags(
  categories: ReadonlyArray<string>,
): string[] {
  const hashtags: string[] = [];
  const seen = new Set<string>();

  for (const category of categories) {
    const cleaned = category.replace(/[^\p{L}\p{N}]/gu, "");
    if (!cleaned) continue;

    const key = cleaned.toLocaleLowerCase("en");
    if (seen.has(key)) continue;

    seen.add(key);
    hashtags.push(`#${cleaned}`);
  }

  return hashtags;
}

/** Canonical public vacancy URL, independent of the deployment host. */
export function jobPublicUrl(jobId: string): string {
  return buildPublicJobUrl(jobId);
}

/**
 * Public URL of the branded Telegram banner.
 *
 * Production publications must always reference the canonical JobEthiopia
 * origin. `APP_BASE_URL` is deliberately ignored here: a preview or local value
 * must never become the image URL for the production channel. The asset is
 * reusable across vacancies.
 */
export function telegramBannerUrl(): string {
  return `${PUBLIC_SITE_ORIGIN}${TELEGRAM_BANNER_PATH}`;
}

/** Builds the English-only structured text before rendering. */
export function buildTelegramPublicationText(
  job: TelegramJobInput,
): PublicationText {
  const categories = uniqueNonEmpty([
    job.categoryName,
    ...(job.categories ?? []),
  ]);
  const experience =
    sanitizeTelegramContent(job.experience) ||
    formatExperience(job.experienceMin ?? null, job.experienceMax ?? null);
  const education = sanitizeTelegramContent(
    job.educationRequirements ?? job.education,
  );
  const requirements = sanitizeTelegramContent(job.requirements);

  return {
    title: cleanText(job.title) || "Job vacancy",
    organizationName:
      uniqueNonEmpty([job.organizationName, job.employerName])[0] ??
      "JobEthiopia",
    categories,
    categoryHashtags: buildCategoryHashtags(categories),
    locationName: cleanText(job.locationName) || null,
    deadline: formatDeadline(job.deadline ?? null),
    employmentType: job.employmentType
      ? formatTelegramEmploymentType(job.employmentType)
      : null,
    experience: experience || null,
    education: education || null,
    requirements: requirements || null,
    description: sanitizeTelegramContent(job.description),
    url: jobPublicUrl(job.id),
  };
}

function sliceSafely(value: string, max: number): string {
  let cut = value.slice(0, Math.max(0, max));
  // Do not split a surrogate pair in half.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

function clip(value: string | null, max: number): string | null {
  if (!value) return null;
  if (value.length <= max) return value;

  const ellipsis = "...";
  const budget = Math.max(1, max - ellipsis.length);
  let cut = sliceSafely(value, budget);
  const nextCharacter = value.charAt(cut.length);
  // Any non-letter/digit (whitespace, punctuation, dash) is a safe boundary.
  const endsAtWordBoundary = !/[\p{L}\p{N}]/u.test(nextCharacter);

  let sentenceEnd = -1;
  for (const match of cut.matchAll(/[.!?](?=\s|$)/g)) {
    sentenceEnd = (match.index ?? -1) + 1;
  }

  // Prefer a complete sentence when it is reasonably close to the budget.
  if (sentenceEnd >= Math.floor(budget * 0.6)) {
    return `${cut.slice(0, sentenceEnd).trimEnd()}${ellipsis}`;
  }

  // Otherwise drop the partial trailing word rather than splitting it.
  if (!endsAtWordBoundary) {
    const lastWhitespace = cut.search(/\s+\S*$/);
    if (lastWhitespace > 0) cut = cut.slice(0, lastWhitespace);
  }

  cut = cut
    .trimEnd()
    .replace(/[,;:\-–—]+$/, "")
    .trimEnd();

  if (!cut) cut = sliceSafely(value, budget).trimEnd();
  return `${cut}${ellipsis}`;
}

function joinHashtags(hashtags: string[], max: number): string {
  let line = "";
  for (const hashtag of hashtags) {
    const next = line.length > 0 ? `${line} ${hashtag}` : hashtag;
    if (next.length > max) break;
    line = next;
  }
  return line;
}

interface CaptionContentLimits {
  description: number;
  requirements: number;
  education: number;
}

const DEFAULT_CONTENT_LIMITS: CaptionContentLimits = {
  description: 180,
  requirements: 220,
  education: 160,
};

function renderWithLimits(
  text: PublicationText,
  limits: CaptionContentLimits,
): string {
  const lines: string[] = ["📢 <b>JOB VACANCY</b>"];

  const title = clip(cleanText(text.title), 140);
  if (title) lines.push(`<b>${escapeTelegramHtml(title)}</b>`);

  const employer = clip(cleanText(text.organizationName), 120);
  if (employer) {
    lines.push(`🏢 <b>Employer:</b> ${escapeTelegramHtml(employer)}`);
  }

  const hashtags = joinHashtags(text.categoryHashtags, 160);
  if (hashtags) lines.push(escapeTelegramHtml(hashtags));

  const location = clip(cleanText(text.locationName), 120);
  if (location) {
    lines.push(`📍 <b>Location:</b> ${escapeTelegramHtml(location)}`);
  }

  if (text.deadline) {
    lines.push(`📅 <b>Deadline:</b> ${escapeTelegramHtml(text.deadline)}`);
  }
  if (text.employmentType) {
    lines.push(
      `💼 <b>Employment Type:</b> ${escapeTelegramHtml(text.employmentType)}`,
    );
  }
  if (text.experience) {
    lines.push(
      `🧠 <b>Experience:</b> ${escapeTelegramHtml(text.experience)}`,
    );
  }

  const education = clip(cleanBlock(text.education), limits.education);
  if (education) {
    lines.push(`🎓 <b>Education:</b> ${escapeTelegramHtml(education)}`);
  }

  const requirements = clip(
    cleanBlock(text.requirements),
    limits.requirements,
  );
  if (requirements) {
    lines.push(`📋 <b>Requirements:</b> ${escapeTelegramHtml(requirements)}`);
  }

  const description = clip(cleanBlock(text.description), limits.description);
  if (description) {
    lines.push(`📝 <b>Summary:</b> ${escapeTelegramHtml(description)}`);
  }

  return lines.join("\n\n");
}

/** Safely truncates rendered HTML without leaving broken tags/entities. */
function truncateTelegramHtml(value: string, max: number): string {
  if (value.length <= max) return value;

  let cut = sliceSafely(value, Math.max(0, max - 80));
  cut = cut.replace(/<[^>]*$/, "").replace(/&[a-zA-Z#0-9]*$/, "");

  const openTags: string[] = [];
  const tagPattern = /<(\/?)([a-z][a-z0-9]*)(?:\s[^>]*)?>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(cut)) !== null) {
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (closing) {
      const index = openTags.lastIndexOf(tag);
      if (index >= 0) openTags.splice(index, 1);
    } else if (tag !== "br") {
      openTags.push(tag);
    }
  }

  let result = `${cut.trimEnd()}...`;
  for (let index = openTags.length - 1; index >= 0; index -= 1) {
    result += `</${openTags[index]}>`;
  }
  return sliceSafely(result, max);
}

/** Renders the final English-only Telegram HTML caption. */
export function renderTelegramMessage(text: PublicationText): string {
  const limits: CaptionContentLimits = { ...DEFAULT_CONTENT_LIMITS };
  let caption = renderWithLimits(text, limits);

  const reducible: Array<keyof CaptionContentLimits> = [
    "description",
    "requirements",
    "education",
  ];

  for (const key of reducible) {
    while (caption.length > MAX_CAPTION_CHARS && limits[key] > 0) {
      const overflow = caption.length - MAX_CAPTION_CHARS;
      const next = Math.max(0, limits[key] - Math.max(40, overflow));
      if (next === limits[key]) break;
      limits[key] = next;
      caption = renderWithLimits(text, limits);
    }
    if (caption.length <= MAX_CAPTION_CHARS) break;
  }

  return truncateTelegramHtml(caption, MAX_CAPTION_CHARS);
}

export function buildTelegramJobMessage(job: TelegramJobInput): string {
  return renderTelegramMessage(buildTelegramPublicationText(job));
}
