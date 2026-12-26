import { eq } from "drizzle-orm";
import { getDb } from "@/db/runtime";
import { jobs } from "../../db/schema/jobs";
import { jobSources } from "../../db/schema/jobSources";
import {
  normalizeTitle,
  normalizeOrganization,
  normalizeDescription,
  normalizeEmploymentType,
  normalizeSalary,
  normalizeExperience,
} from "../normalization";
import { computeContentHash } from "../normalization/hash";
import { detectDuplicate } from "../dedup";
import {
  resolveOrganization,
  resolveLocation,
  resolveProfession,
  resolveCategory,
} from "./resolveEntities";
import { upsertJob } from "./upsertJob";
import { updateLastSeenAt } from "./updateLastSeenAt";
import { updateJob, getStoredHash, contentChanged } from "./updateJob";
import { createJobSource } from "./createJobSource";
import { validateRawJobInput } from "../validations/rawJobInput";
import { normalizeApplicantEligibility } from "../jobs/applicantEligibility";
import type { RawJobInput, IngestionResult } from "./types";

/**
 * Ingests a raw job listing into the JobEthiopia database.
 *
 * This is a **write service** that:
 * - normalizes raw input using Batch 1 utilities
 * - resolves entities (organization, location, profession, category)
 * - computes a content hash for duplicate detection
 * - detects duplicates using the four-level cascade from Batch 2
 * - creates the job and job-source linkage if the listing is unique
 * - handles cross-source encounters by creating job-source relationships
 *
 * This function must NOT:
 * - publish jobs (status remains DRAFT)
 * - fetch external websites
 * - send emails
 * - modify source health fields (lastSuccessfulCheck, etc.)
 * - schedule work
 * - expose API endpoints
 *
 * @param input - Raw job data from an external source
 * @returns IngestionResult indicating CREATED, DUPLICATE, UPDATED, LINKED, or POSSIBLE_DUPLICATE
 * @throws Database errors propagate to the caller without being swallowed
 */
export async function ingestJob(
  input: RawJobInput,
): Promise<IngestionResult> {
  // 0. Validate raw input
  const validation = validateRawJobInput(input);
  if (!validation.success) {
    throw new Error(`Invalid job input: ${validation.error}`);
  }
  const db = await getDb();

  // 1. Normalize raw input
  const normalizedTitle = normalizeTitle(input.title);
  const normalizedOrgName = normalizeOrganization(input.organizationName);
  const normalizedDescription = normalizeDescription(input.description);
  const normalizedEmploymentType = normalizeEmploymentType(
    input.employmentType ?? null,
  );
  const normalizedSalary = normalizeSalary(input.salaryRaw ?? null);
  const normalizedExperience = normalizeExperience(input.experienceRaw ?? null);

  const postedAt = input.postedAt ? new Date(input.postedAt) : null;
  const deadline = input.deadline ? new Date(input.deadline) : null;
  const applicantEligibility = normalizeApplicantEligibility(
    input.applicantEligibility,
  );

  // 2. Resolve entities
  const organizationId = await resolveOrganization(normalizedOrgName);
  const locationId = input.locationName
    ? await resolveLocation(input.locationName)
    : null;
  const professionId = input.professionName
    ? await resolveProfession(input.professionName)
    : null;
  const categoryId = input.categoryName
    ? await resolveCategory(input.categoryName)
    : null;

  // 3. Compute content hash
  const rawHash = computeContentHash({
    normalizedTitle,
    organizationId,
    locationId: locationId ?? "",
    normalizedDescription,
    deadline: deadline?.toISOString() ?? "",
    applicationUrl: input.applicationUrl ?? "",
  });

  // 4. Detect duplicate
  const duplicateResult = await detectDuplicate({
    sourceId: input.sourceId,
    externalId: input.externalId,
    sourceUrl: input.sourceUrl,
    rawHash,
    organizationId,
    normalizedTitle,
    locationId,
  });

  // 5. Handle duplicate
  if (duplicateResult.classification === "DUPLICATE") {
    // L3 CONTENT_HASH — cross-source match: create jobSource for current source
    if (duplicateResult.level === "CONTENT_HASH" && duplicateResult.matchedJobId) {
      const currentJobSourceId = await createJobSource({
        jobId: duplicateResult.matchedJobId,
        sourceId: input.sourceId,
        sourceUrl: input.sourceUrl ?? null,
        externalId: input.externalId ?? null,
        rawHash,
      });

      const storedHash = await getStoredHash(currentJobSourceId);

      let outcome: IngestionResult["outcome"] = "UPDATED";

      if (contentChanged(storedHash, rawHash)) {
        // Content changed — update job with current source's data
        const contentApplied = await updateJob({
          jobId: duplicateResult.matchedJobId,
          jobSourceId: currentJobSourceId,
          normalizedTitle,
          normalizedDescription,
          locationId,
          professionId,
          categoryId,
          employmentType: normalizedEmploymentType,
          salaryMin: normalizedSalary.salaryMin,
          salaryMax: normalizedSalary.salaryMax,
          salaryCurrency: normalizedSalary.salaryCurrency,
          salaryPeriod: normalizedSalary.salaryPeriod,
          experienceMin: normalizedExperience.experienceMin,
          experienceMax: normalizedExperience.experienceMax,
          responsibilities: input.responsibilities ?? null,
          requirements: input.requirements ?? null,
          educationRequirements: input.educationRequirements ?? null,
          benefits: input.benefits ?? null,
          postedAt,
          deadline,
          applicantEligibility,
          applicationUrl: input.applicationUrl ?? null,
          rawHash,
        });
        outcome = contentApplied ? "UPDATED" : "DUPLICATE";
      } else {
        // Content unchanged — refresh rawHash and lastSeenAt for current source
        await db
          .update(jobSources)
          .set({ rawHash, lastSeenAt: new Date() })
          .where(eq(jobSources.id, currentJobSourceId));
      }

      // Set lastVerifiedAt
      await db
        .update(jobs)
        .set({ lastVerifiedAt: new Date() })
        .where(eq(jobs.id, duplicateResult.matchedJobId));

      return {
        outcome,
        jobId: duplicateResult.matchedJobId,
        jobSourceId: currentJobSourceId,
        matchedJobId: duplicateResult.matchedJobId,
        matchedJobSourceId: duplicateResult.matchedJobSourceId,
        duplicateLevel: duplicateResult.level,
        duplicateConfidence: duplicateResult.confidence,
        duplicateReason: duplicateResult.reason,
      };
    }

    // L1/L2 confirmed duplicate: check if content changed
    const hasJobSource = !!duplicateResult.matchedJobSourceId;

    if (hasJobSource) {
      const storedHash = await getStoredHash(duplicateResult.matchedJobSourceId!);

      if (contentChanged(storedHash, rawHash)) {
        // Content changed — update job in transaction
        const contentApplied = await updateJob({
          jobId: duplicateResult.matchedJobId!,
          jobSourceId: duplicateResult.matchedJobSourceId!,
          normalizedTitle,
          normalizedDescription,
          locationId,
          professionId,
          categoryId,
          employmentType: normalizedEmploymentType,
          salaryMin: normalizedSalary.salaryMin,
          salaryMax: normalizedSalary.salaryMax,
          salaryCurrency: normalizedSalary.salaryCurrency,
          salaryPeriod: normalizedSalary.salaryPeriod,
          experienceMin: normalizedExperience.experienceMin,
          experienceMax: normalizedExperience.experienceMax,
          responsibilities: input.responsibilities ?? null,
          requirements: input.requirements ?? null,
          educationRequirements: input.educationRequirements ?? null,
          benefits: input.benefits ?? null,
          postedAt,
          deadline,
          applicantEligibility,
          applicationUrl: input.applicationUrl ?? null,
          rawHash,
        });

        // Set lastVerifiedAt
        await db
          .update(jobs)
          .set({ lastVerifiedAt: new Date() })
          .where(eq(jobs.id, duplicateResult.matchedJobId!));

        return {
          outcome: contentApplied ? "UPDATED" : "DUPLICATE",
          jobId: duplicateResult.matchedJobId,
          jobSourceId: duplicateResult.matchedJobSourceId,
          matchedJobId: duplicateResult.matchedJobId,
          matchedJobSourceId: duplicateResult.matchedJobSourceId,
          duplicateLevel: duplicateResult.level,
          duplicateConfidence: duplicateResult.confidence,
          duplicateReason: duplicateResult.reason,
        };
      }

      // Content unchanged — just update lastSeenAt
      await updateLastSeenAt(duplicateResult.matchedJobSourceId!);
    }

    // Set lastVerifiedAt for all confirmed duplicates with a known jobId
    if (duplicateResult.matchedJobId) {
      await db
        .update(jobs)
        .set({ lastVerifiedAt: new Date() })
        .where(eq(jobs.id, duplicateResult.matchedJobId));
    }

    return {
      outcome: "DUPLICATE",
      jobId: null,
      jobSourceId: null,
      matchedJobId: duplicateResult.matchedJobId,
      matchedJobSourceId: duplicateResult.matchedJobSourceId,
      duplicateLevel: duplicateResult.level,
      duplicateConfidence: duplicateResult.confidence,
      duplicateReason: duplicateResult.reason,
    };
  }

  if (duplicateResult.classification === "POSSIBLE_DUPLICATE") {
    // L4 ORG_TITLE_LOCATION — link current source to matched job
    if (duplicateResult.level === "ORG_TITLE_LOCATION" && duplicateResult.matchedJobId) {
      const currentJobSourceId = await createJobSource({
        jobId: duplicateResult.matchedJobId,
        sourceId: input.sourceId,
        sourceUrl: input.sourceUrl ?? null,
        externalId: input.externalId ?? null,
        rawHash,
      });

      return {
        outcome: "LINKED",
        jobId: duplicateResult.matchedJobId,
        jobSourceId: currentJobSourceId,
        matchedJobId: duplicateResult.matchedJobId,
        matchedJobSourceId: duplicateResult.matchedJobSourceId,
        duplicateLevel: duplicateResult.level,
        duplicateConfidence: duplicateResult.confidence,
        duplicateReason: duplicateResult.reason,
      };
    }

    return {
      outcome: "POSSIBLE_DUPLICATE",
      jobId: null,
      jobSourceId: null,
      matchedJobId: duplicateResult.matchedJobId,
      matchedJobSourceId: duplicateResult.matchedJobSourceId,
      duplicateLevel: duplicateResult.level,
      duplicateConfidence: duplicateResult.confidence,
      duplicateReason: duplicateResult.reason,
    };
  }

  // 6. UNIQUE — create job and job-source linkage
  const { jobId, jobSourceId } = await upsertJob({
    normalizedTitle,
    normalizedDescription,
    organizationId,
    locationId,
    professionId,
    categoryId,
    employmentType: normalizedEmploymentType,
    salaryMin: normalizedSalary.salaryMin,
    salaryMax: normalizedSalary.salaryMax,
    salaryCurrency: normalizedSalary.salaryCurrency,
    salaryPeriod: normalizedSalary.salaryPeriod,
    experienceMin: normalizedExperience.experienceMin,
    experienceMax: normalizedExperience.experienceMax,
    responsibilities: input.responsibilities ?? null,
    requirements: input.requirements ?? null,
    educationRequirements: input.educationRequirements ?? null,
    benefits: input.benefits ?? null,
    postedAt,
    deadline,
    applicantEligibility,
    applicationUrl: input.applicationUrl ?? null,
    sourceId: input.sourceId,
    externalId: input.externalId ?? null,
    sourceUrl: input.sourceUrl ?? null,
    rawHash,
  });

  // 7. Return result
  return {
    outcome: "CREATED",
    jobId,
    jobSourceId,
    matchedJobId: null,
    matchedJobSourceId: null,
    duplicateLevel: null,
    duplicateConfidence: null,
    duplicateReason: null,
  };
}
