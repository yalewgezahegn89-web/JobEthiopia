import type { Metadata } from "next";
import { LocalizedLink } from "@/components/i18n/localized-link";
import { notFound } from "next/navigation";
import {
  fetchJobById,
  fetchJobs,
  formatDate,
  freshnessLabel,
  closingState,
  type PublicJobDetail,
  type PublicJobSummary,
} from "@/lib/jobs/public";
import { selectRelatedJobs } from "@/lib/jobs/related";
import { loadJobSkillsWithNames } from "@/lib/career/prep";
import { CareerPrepSection } from "@/components/career/career-prep-section";
import { getI18n, getCurrentLocale } from "@/lib/i18n/server";
import type { Locale } from "@/lib/i18n/locale";
import type { Messages } from "@/lib/i18n/dictionary";
import { getCurrentUser } from "@/lib/auth/context";
import { isJobSaved } from "@/lib/savedJobs/dal";
import {
  absoluteUrl,
  buildPageMetadata,
  NOINDEX_METADATA,
} from "@/lib/seo/metadata";
import {
  buildJobPostingLd,
  serializeJsonLd,
} from "@/lib/seo/structuredData";
import { Breadcrumb } from "@/components/public/breadcrumb";
import JobShare from "@/components/job-share";
import { ApplyButton } from "@/components/applications/apply-button";
import { SaveButton } from "@/components/saved-jobs/save-button";
import JobCard from "@/components/job-card";
import { Badge } from "@/components/ui/badge";
import { BrandMark } from "@/components/ui/brand-mark";
import AdSlot from "@/components/ads/ad-slot";

export const dynamic = "force-dynamic";

function truncateMetadata(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return clean.slice(0, maxLength - 3).trimEnd() + "...";
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;

  let job: PublicJobDetail | null = null;
  try {
    job = await fetchJobById(id);
  } catch {
    // fall through to fallback metadata
  }

  if (!job) {
    return {
      title: { absolute: "Job | JobEthiopia" },
      description: "Job details on JobEthiopia.",
      robots: NOINDEX_METADATA,
    };
  }

  const title = job.title;
  const org = job.organizationName ?? "";
  const description = job.description
    ? truncateMetadata(job.description, 160)
    : `${title}${org ? ` at ${org}` : ""} — find verified jobs on JobEthiopia.`;

  // DB-backed content is not translated: locale-prefixed URLs are UI shells, so
  // every locale shares the English canonical and intentionally emits no hreflang.
  return buildPageMetadata({
    path: `/jobs/${id}`,
    locale: "en",
    canonicalLocale: "en",
    title,
    description,
    openGraphType: "article",
  });
}

function formatEmploymentType(value: string | null): string | null {
  return value ? value.replace("_", " ") : null;
}

function sentenceCase(value: string | null): string | null {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : null;
}

function experienceText(
  min: number | null,
  max: number | null,
): string | null {
  if (min == null && max == null) {
    return null;
  }
  if (min != null && max != null) {
    return min === max ? `${min} years` : `${min} - ${max} years`;
  }
  if (min != null) {
    return `${min}+ years`;
  }
  return `Up to ${max} years`;
}

type ApplicationAction =
  | { kind: "email"; href: string; gmailHref: string }
  | { kind: "website"; href: string };

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const LINK_PATTERN =
  /(https?:\/\/[^\s<>"']+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi;
const SINGLE_EMAIL_PATTERN = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;

function extractEmails(value: string | null | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.match(EMAIL_PATTERN) ?? [])];
}

function extractHowToApply(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = value.match(
    /(?:^|\n)\s*How\s+to\s+Apply\s*:\s*([\s\S]*)/i,
  );
  return match?.[1]?.trim() || null;
}

function buildMailtoHref(emails: string[], subject: string): string {
  const mailto = new URL(`mailto:${emails.join(",")}`);
  mailto.searchParams.set("subject", subject);
  return mailto.toString();
}

function createEmailAction(
  emails: string[],
  title: string,
): ApplicationAction | null {
  const uniqueEmails = [
    ...new Set(emails.map((email) => email.trim()).filter(Boolean)),
  ];
  if (uniqueEmails.length === 0) return null;

  const subject = `Application for ${title}`;
  const gmail = new URL("https://mail.google.com/mail/");
  gmail.searchParams.set("view", "cm");
  gmail.searchParams.set("fs", "1");
  gmail.searchParams.set("to", uniqueEmails.join(","));
  gmail.searchParams.set("su", subject);

  return {
    kind: "email",
    href: buildMailtoHref(uniqueEmails, subject),
    gmailHref: gmail.toString(),
  };
}

function resolveApplicationAction(
  applicationUrl: string | null,
  title: string,
  description: string | null,
): ApplicationAction | null {
  const instructions = extractHowToApply(description);

  if (applicationUrl) {
    try {
      const parsed = new URL(applicationUrl);
      if (parsed.protocol === "mailto:") {
        const parsedAddressText = decodeURIComponent(parsed.pathname);
        const emails = [
          ...extractEmails(parsedAddressText),
          ...extractEmails(instructions),
        ];
        const action = createEmailAction(emails, title);
        if (action) return action;
      }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return { kind: "website", href: parsed.toString() };
      }
    } catch {
      // Ignore malformed or unsupported application targets and inspect the
      // human-readable application instructions below instead.
    }
  }

  const emails = [
    ...extractEmails(applicationUrl),
    ...extractEmails(instructions),
  ];
  const emailAction = createEmailAction(emails, title);
  if (emailAction) return emailAction;

  const website = instructions?.match(/https?:\/\/[^\s<>"']+/i)?.[0];
  if (website) {
    try {
      const parsed = new URL(website.replace(/[),.;!?]+$/, ""));
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return { kind: "website", href: parsed.toString() };
      }
    } catch {
      // No safe website URL was supplied.
    }
  }

  return null;
}

function TextWithLinks({
  value,
  className,
  linksEnabled = true,
  emailSubject,
}: {
  value: string;
  className: string;
  linksEnabled?: boolean;
  emailSubject?: string;
}) {
  if (!linksEnabled) {
    return <p className={className}>{value}</p>;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  const pattern = new RegExp(LINK_PATTERN.source, "gi");

  while ((match = pattern.exec(value)) !== null) {
    const rawToken = match[0];
    const token = rawToken.replace(/[),.;!?]+$/, "");
    if (!token) continue;
    const tokenStart = match.index;
    const tokenEnd = tokenStart + token.length;

    if (tokenStart > cursor) {
      parts.push(value.slice(cursor, tokenStart));
    }

    const isEmail = SINGLE_EMAIL_PATTERN.test(token);
    if (isEmail) {
      parts.push(
        <a
          key={`email-${tokenStart}`}
          href={emailSubject ? buildMailtoHref([token], emailSubject) : `mailto:${token}`}
          className="break-all font-medium text-primary underline underline-offset-2 hover:text-primary-hover"
        >
          {token}
        </a>,
      );
    } else {
      parts.push(
        <a
          key={`url-${tokenStart}`}
          href={token}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all font-medium text-primary underline underline-offset-2 hover:text-primary-hover"
        >
          {token}
        </a>,
      );
    }

    if (tokenEnd < tokenStart + rawToken.length) {
      parts.push(rawToken.slice(token.length));
    }
    cursor = tokenStart + rawToken.length;
  }

  if (cursor < value.length) {
    parts.push(value.slice(cursor));
  }

  return <p className={className}>{parts}</p>;
}

function orgInitials(name: string | null | undefined): string | null {
  if (!name) {
    return null;
  }
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return null;
  }
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return (words[0][0] + words[1][0]).toUpperCase();
}

export default async function JobPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const t = await getI18n();

  let locale: Locale = "en";
  try {
    locale = await getCurrentLocale();
  } catch {
    locale = "en";
  }

  let job: PublicJobDetail | null = null;
  let loadError = false;

  try {
    job = await fetchJobById(id);
  } catch {
    loadError = true;
  }

  if (loadError) {
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-12">
        <ErrorState
          heading={t.jobs.loadJobHeading}
          body={t.jobs.loadJobBody}
          ctaHref="/jobs"
          ctaLabel={t.jobs.backToJobs}
        />
      </div>
    );
  }

  if (!job) {
    notFound();
  }

  const employmentType = formatEmploymentType(job.employmentType);
  const experience = experienceText(job.experienceMin, job.experienceMax);
  const freshness = freshnessLabel(job.postedAt, undefined, t.jobs);
  const verifiedFreshness = freshnessLabel(job.lastVerifiedAt, undefined, t.jobs);
  const closing = closingState(job.deadline, job.status);
  const applicationAction = resolveApplicationAction(
    job.applicationUrl,
    job.title,
    job.description,
  );

  let currentUser: Awaited<ReturnType<typeof getCurrentUser>> = null;
  try {
    currentUser = await getCurrentUser();
  } catch {
    currentUser = null;
  }

  const showInternalApply =
    currentUser?.role === "CANDIDATE" &&
    closing !== "EXPIRED" &&
    applicationAction === null;

  const showExternalApply = applicationAction !== null && closing !== "EXPIRED";

  const canSaveJob =
    currentUser?.role === "CANDIDATE" && job.status === "PUBLISHED";

  const candidateIdForPrep =
    currentUser?.role === "CANDIDATE" ? currentUser.id : null;

  let jobSkills: Awaited<ReturnType<typeof loadJobSkillsWithNames>> = new Map();
  try {
    jobSkills = await loadJobSkillsWithNames([job.id]);
  } catch {
    jobSkills = new Map();
  }
  const preSkillList = jobSkills.get(job.id) ?? [];
  let initialSaved = false;
  if (canSaveJob && currentUser) {
    try {
      initialSaved = await isJobSaved(currentUser.id, job.id);
    } catch {
      initialSaved = false;
    }
  }

  let relatedItems: PublicJobSummary[] = [];
  try {
    const relatedResult = await fetchJobs({
      page: 1,
      limit: 8,
      status: "PUBLISHED",
    });
    relatedItems = selectRelatedJobs(
      relatedResult.items,
      job.id,
      {
        category: job.categoryName ?? null,
        profession: job.professionName ?? null,
      },
      3,
    );
  } catch {
    relatedItems = [];
  }

  const jsonLd = buildJobPostingLd(job, absoluteUrl(`/jobs/${id}`));

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-8 sm:py-10">
      <Breadcrumb
        items={[
          { label: t.common.home, href: "/" },
          { label: t.nav.jobs, href: "/jobs" },
          { label: job.title },
        ]}
        t={t}
      />

      <article className="mt-5">
        <JobHeader
          job={job}
          t={t}
          employmentType={employmentType}
          experience={experience}
          freshness={freshness}
          verifiedFreshness={verifiedFreshness}
          closing={closing}
        />

        <div className="mt-6 grid gap-8 lg:grid-cols-[1fr_320px]">
          <div className="min-w-0">
            <main className="space-y-8">
              <ContentSections
                job={job}
                t={t}
                linksEnabled={closing !== "EXPIRED"}
              />
              <SourceSection
                job={job}
                t={t}
                closing={closing}
                applicationAction={applicationAction}
              />
            </main>
          </div>

          <aside
            aria-label={t.jobs.jobOverviewLabel}
            className="min-w-0 lg:sticky lg:top-6 lg:self-start"
          >
            <div className="space-y-4">
              <section
                aria-label={t.jobs.applyAndSaveLabel}
                className="rounded-xl border border-border bg-surface p-5"
              >
                <DeadlineNote
                  closing={closing}
                  deadlineText={job.deadlineText}
                  t={t}
                />

                {showInternalApply && (
                  <div className="mt-4">
                    <ApplyButton jobId={job.id} jobTitle={job.title} />
                  </div>
                )}

                {showExternalApply && applicationAction && (
                  <div className="mt-4 space-y-2">
                    <a
                      href={applicationAction.href}
                      {...(applicationAction.kind === "website"
                        ? { target: "_blank", rel: "noopener noreferrer" }
                        : {})}
                      className="focus-visible:outline-2 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-6 py-3 text-base font-semibold text-white shadow-sm transition-all duration-200 hover:bg-primary-hover hover:shadow-md focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      {applicationAction.kind === "email"
                        ? t.jobs.emailEmployer
                        : t.jobs.applyOnEmployerSite}
                      {applicationAction.kind === "website" && (
                        <ExternalIcon className="h-4 w-4" />
                      )}
                    </a>
                    {applicationAction.kind === "email" ? (
                      <>
                        <p className="text-xs text-muted">{t.jobs.emailApplyHint}</p>
                        <a
                          href={applicationAction.gmailHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex text-sm font-medium text-primary underline underline-offset-2 hover:text-primary-hover"
                        >
                          {t.jobs.openGmail}
                        </a>
                      </>
                    ) : (
                      <p className="text-xs text-muted">{t.jobs.externalApplyHint}</p>
                    )}
                  </div>
                )}

                {!currentUser && closing !== "EXPIRED" && !showExternalApply && (
                  <div className="mt-4 rounded-lg border border-border bg-surface p-4 text-center">
                    <p className="text-sm text-muted">{t.jobs.loginToApplyHint}</p>
                    <div className="mt-3 flex flex-wrap justify-center gap-2">
                      <LocalizedLink
                        href="/login"
                        className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                      >
                        {t.jobs.loginToApplyCta}
                      </LocalizedLink>
                      <LocalizedLink
                        href="/register"
                        className="inline-flex items-center justify-center rounded-lg border border-border px-5 py-2.5 text-sm font-semibold text-foreground hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                      >
                        {t.jobs.registerToApplyCta}
                      </LocalizedLink>
                    </div>
                  </div>
                )}

                {closing === "EXPIRED" && (
                  <p className="mt-4 text-sm font-medium text-destructive">
                    {t.jobs.closedNotice}
                  </p>
                )}

                <div className="mt-5 flex flex-wrap gap-2.5">
                  <JobShare title={job.title} />
                  {canSaveJob && (
                    <div className="inline-flex">
                      <SaveButton
                        jobId={job.id}
                        initialSaved={initialSaved}
                      />
                    </div>
                  )}
                </div>
              </section>

              <KeyFacts job={job} t={t} closing={closing} />

              {preSkillList.length > 0 || candidateIdForPrep ? (
                <CareerPrepSection
                  t={t}
                  locale={locale}
                  job={job}
                  skills={preSkillList}
                  candidateId={candidateIdForPrep}
                />
              ) : null}

              <AdSlot
                placementId="job-detail-sidebar"
                pathname={`/jobs/${job.id}`}
                locale={locale}
                t={t}
              />
            </div>
          </aside>
        </div>
      </article>

      {relatedItems.length > 0 && (
        <section className="mt-12" aria-labelledby="related-jobs-heading">
          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-primary">
                {t.jobs.keepExploring}
              </p>
              <h2
                id="related-jobs-heading"
                className="text-xl font-semibold tracking-tight"
              >
                {t.jobs.moreOpportunities}
              </h2>
            </div>
            <LocalizedLink
              href="/jobs"
              className="focus-visible:outline-2 hidden shrink-0 text-sm font-semibold text-primary hover:text-primary-hover focus-visible:outline-offset-2 focus-visible:outline-primary sm:inline-flex"
            >
              {t.home.viewAllJobs}
            </LocalizedLink>
          </div>
          <ul className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {relatedItems.map((relatedJob) => (
              <li key={relatedJob.id} className="h-full">
                <JobCard job={relatedJob} t={t} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
        />
      )}
    </div>
  );
}

function JobHeader({
  job,
  t,
  employmentType,
  experience,
  freshness,
  verifiedFreshness,
  closing,
}: {
  job: PublicJobDetail;
  t: Messages;
  employmentType: string | null;
  experience: string | null;
  freshness: string | null;
  verifiedFreshness: string | null;
  closing: "OPEN" | "CLOSING" | "EXPIRED" | null;
}) {
  const initials = orgInitials(job.organizationName);
  const verified = job.verificationStatus === "VERIFIED";

  return (
    <header className="rounded-xl border border-border bg-surface p-6 sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          {job.organizationLogoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={job.organizationLogoUrl}
              alt={t.organizations.logoAlt(job.organizationName ?? "Employer")}
              className="h-14 w-14 shrink-0 rounded-xl bg-surface-raised object-contain"
            />
          ) : initials ? (
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-primary-light text-xl font-bold text-primary">
              {initials}
            </span>
          ) : (
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-surface-raised">
              <BrandMark size={32} />
            </span>
          )}
          <div className="min-w-0">
            <p className="truncate text-base font-medium text-muted">
              {job.organizationName ?? "JobEthiopia"}
            </p>
            {verified && <Badge variant="success">{t.common.verified}</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DeadlineBadge
            t={t}
            closing={closing}
            deadlineText={job.deadlineText}
          />
          {freshness && <Badge variant="default">{freshness}</Badge>}
        </div>
      </div>

      <h1 className="mt-5 max-w-3xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
        {job.title}
      </h1>

      {(job.locationName || employmentType || job.professionName) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {job.locationName && (
            <Badge variant="info">
              <PinIcon className="h-3.5 w-3.5" />
              {job.locationName}
            </Badge>
          )}
          {employmentType && <Badge variant="default">{employmentType}</Badge>}
          {job.professionName && (
            <Badge variant="default">{job.professionName}</Badge>
          )}
          {job.categoryName && (
            <Badge variant="default">{job.categoryName}</Badge>
          )}
          {experience && <Badge variant="default">{experience}</Badge>}
        </div>
      )}

      {verifiedFreshness && (
        <p className="mt-4 text-xs text-subtle">
          {t.jobs.verifiedFreshnessPrefix} {verifiedFreshness}
        </p>
      )}
    </header>
  );
}

function KeyFacts({
  job,
  t,
  closing,
}: {
  job: PublicJobDetail;
  t: Messages;
  closing: "OPEN" | "CLOSING" | "EXPIRED" | null;
}) {
  const experience = experienceText(job.experienceMin, job.experienceMax);
  return (
    <section
      aria-label={t.jobs.keyFactsLabel}
      className="rounded-xl border border-border bg-surface p-5"
    >
      <h2 className="text-base font-semibold tracking-tight">
        {t.jobs.keyFacts}
      </h2>
      <dl className="mt-4 space-y-3 text-sm">
        <Fact
          label={t.jobs.deadline}
          value={job.deadlineText ?? t.jobs.rolling}
          emphasise={closing === "CLOSING" || closing === "EXPIRED"}
          closing={closing}
        />
        {job.salaryText && <Fact label={t.jobs.salary} value={job.salaryText} />}
        {job.locationName && (
          <Fact label={t.search.location} value={job.locationName} />
        )}
        {employmentTypeDisplay(job.employmentType) && (
          <Fact
            label={t.search.employmentType}
            value={employmentTypeDisplay(job.employmentType)!}
          />
        )}
        {job.categoryName && (
          <Fact label={t.search.category} value={job.categoryName} />
        )}
        {job.professionName && (
          <Fact label={t.search.profession} value={job.professionName} />
        )}
        {experience && <Fact label={t.jobs.experience} value={experience} />}
        {formatDate(job.postedAt) && (
          <Fact label={t.jobs.posted} value={formatDate(job.postedAt)!} />
        )}
      </dl>
    </section>
  );
}

function employmentTypeDisplay(value: string | null): string | null {
  return value ? value.replace("_", " ") : null;
}

function Fact({
  label,
  value,
  emphasise,
  closing,
}: {
  label: string;
  value: string;
  emphasise?: boolean;
  closing?: "OPEN" | "CLOSING" | "EXPIRED" | null;
}) {
  const valueClass =
    closing === "EXPIRED"
      ? "text-destructive"
      : closing === "CLOSING"
        ? "text-warning"
        : emphasise
          ? "font-semibold text-foreground"
          : "text-foreground";
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className={`text-right font-medium ${valueClass}`}>{value}</dd>
    </div>
  );
}

function DeadlineBadge({
  t,
  closing,
  deadlineText,
}: {
  t: Messages;
  closing: "OPEN" | "CLOSING" | "EXPIRED" | null;
  deadlineText: string | null;
}) {
  if (closing === "EXPIRED") {
    return <Badge variant="destructive">{t.common.expiry}</Badge>;
  }
  if (closing === "CLOSING") {
    return (
      <Badge variant="warning">
        <ClockIcon className="h-3.5 w-3.5" />
        {t.common.closingSoon}
      </Badge>
    );
  }
  if (closing === "OPEN" && deadlineText) {
    return <Badge variant="success">{t.common.open}</Badge>;
  }
  return null;
}

function DeadlineNote({
  t,
  closing,
  deadlineText,
}: {
  t: Messages;
  closing: "OPEN" | "CLOSING" | "EXPIRED" | null;
  deadlineText: string | null;
}) {
  if (!deadlineText && closing !== "EXPIRED" && closing !== "CLOSING") {
    return null;
  }
  if (closing === "EXPIRED") {
    return (
      <p className="text-sm font-semibold text-destructive">
        {t.common.deadlinePrefix} {deadlineText ?? t.common.expiry}
      </p>
    );
  }
  if (closing === "CLOSING") {
    return (
      <p className="text-sm font-semibold text-warning">
        {t.common.deadlinePrefix} {deadlineText}
      </p>
    );
  }
  return (
    <p className="text-sm font-medium text-muted">
      {t.common.deadlinePrefix} {deadlineText}
    </p>
  );
}

function ContentSections({
  job,
  t,
  linksEnabled,
}: {
  job: PublicJobDetail;
  t: Messages;
  linksEnabled: boolean;
}) {
  return (
    <>
      {job.description && (
        <section>
          <SectionHeading>{t.jobs.aboutRole}</SectionHeading>
          <TextWithLinks
            value={sentenceCase(job.description) ?? ""}
            className="mt-3 whitespace-pre-line text-base leading-relaxed text-foreground"
            linksEnabled={linksEnabled}
            emailSubject={`Application for ${job.title}`}
          />
        </section>
      )}

      {job.responsibilities && (
        <section>
          <SectionHeading>{t.jobs.responsibilities}</SectionHeading>
          <TextWithLinks
            value={sentenceCase(job.responsibilities) ?? ""}
            className="mt-3 whitespace-pre-line text-base leading-relaxed text-foreground"
            linksEnabled={linksEnabled}
            emailSubject={`Application for ${job.title}`}
          />
        </section>
      )}

      {job.requirements && (
        <section>
          <SectionHeading>{t.jobs.requirements}</SectionHeading>
          <TextWithLinks
            value={sentenceCase(job.requirements) ?? ""}
            className="mt-3 whitespace-pre-line text-base leading-relaxed text-foreground"
            linksEnabled={linksEnabled}
            emailSubject={`Application for ${job.title}`}
          />
        </section>
      )}

      {job.educationRequirements && (
        <section>
          <SectionHeading>{t.jobs.qualifications}</SectionHeading>
          <TextWithLinks
            value={sentenceCase(job.educationRequirements) ?? ""}
            className="mt-3 whitespace-pre-line text-base leading-relaxed text-foreground"
            linksEnabled={linksEnabled}
            emailSubject={`Application for ${job.title}`}
          />
        </section>
      )}

      {job.benefits && (
        <section>
          <SectionHeading>{t.jobs.benefits}</SectionHeading>
          <TextWithLinks
            value={sentenceCase(job.benefits) ?? ""}
            className="mt-3 whitespace-pre-line text-base leading-relaxed text-foreground"
            linksEnabled={linksEnabled}
            emailSubject={`Application for ${job.title}`}
          />
        </section>
      )}
    </>
  );
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="border-b border-border-subtle pb-1 text-xl font-semibold tracking-tight text-foreground">
      {children}
    </h2>
  );
}

function SourceSection({
  job,
  t,
  closing,
  applicationAction,
}: {
  job: PublicJobDetail;
  t: Messages;
  closing: "OPEN" | "CLOSING" | "EXPIRED" | null;
  applicationAction: ApplicationAction | null;
}) {
  const verified = job.verificationStatus === "VERIFIED";
  const instructions = extractHowToApply(job.description);
  if (applicationAction || instructions) {
    return (
      <section
        aria-label={t.jobs.howToApply}
        className="rounded-xl border border-border bg-surface p-5"
      >
        <h2 className="text-base font-semibold tracking-tight">
          {t.jobs.howToApply}
        </h2>
        {instructions ? (
          <TextWithLinks
            value={instructions}
            className="mt-2 whitespace-pre-line text-sm leading-6 text-foreground"
            linksEnabled={closing !== "EXPIRED"}
            emailSubject={`Application for ${job.title}`}
          />
        ) : (
          <p className="mt-2 text-sm leading-6 text-muted">
            {t.jobs.howToApplyBody}
          </p>
        )}
        {closing !== "EXPIRED" && applicationAction?.kind === "email" && (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <a
              href={applicationAction.href}
              className="font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
            >
              {t.jobs.emailEmployer}
            </a>
            <a
              href={applicationAction.gmailHref}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
            >
              {t.jobs.openGmail}
            </a>
          </div>
        )}
        {closing !== "EXPIRED" && applicationAction?.kind === "website" && (
          <a
            href={applicationAction.href}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 inline-flex font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
          >
            {t.jobs.applyOnEmployerSite}
          </a>
        )}
      </section>
    );
  }

  if (verified || (closing === "OPEN" && job.deadlineText)) {
    return (
      <section
        aria-label={t.jobs.trustSectionTitle}
        className="rounded-xl border border-border bg-surface p-5"
      >
        <h2 className="text-base font-semibold tracking-tight">
          {t.jobs.trustSectionTitle}
        </h2>
        <dl className="mt-3 space-y-2 text-sm text-muted">
          {verified && (
            <div className="flex items-center gap-2">
              <Badge variant="success">{t.common.verified}</Badge>
              <span>{t.jobs.verifiedListing}</span>
            </div>
          )}
          {closing === "OPEN" && job.deadlineText && (
            <div className="flex items-center gap-2">
              <CalendarIcon className="h-4 w-4 text-subtle" />
              <span>{t.jobs.applyBefore(job.deadlineText)}</span>
            </div>
          )}
        </dl>
      </section>
    );
  }

  return null;
}

function ErrorState({
  heading,
  body,
  ctaHref,
  ctaLabel,
}: {
  heading: string;
  body: string;
  ctaHref: string;
  ctaLabel: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-surface px-6 py-16 text-center">
      <h1 className="text-2xl font-bold text-foreground">{heading}</h1>
      <p className="mt-2 max-w-md text-sm leading-6 text-muted">{body}</p>
      <LocalizedLink
        href={ctaHref}
        className="focus-visible:outline-2 mt-6 inline-flex items-center justify-center rounded-lg bg-primary px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition-all duration-200 hover:bg-primary-hover hover:shadow-md focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {ctaLabel}
      </LocalizedLink>
    </div>
  );
}

function PinIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function ExternalIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
    </svg>
  );
}

function ClockIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}

function CalendarIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}
