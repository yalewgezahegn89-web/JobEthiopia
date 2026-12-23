export { ingestJob } from "./ingest";

export type { RawJobInput, IngestionResult, IngestionOutcome } from "./types";

export { ingestJobs } from "./batch";
export type {
  BatchIngestionInput,
  BatchIngestionItemResult,
  BatchIngestionResult,
} from "./batch";

export {
  selectEligibleDueSources,
  isApprovedAutomatedAirlineWebsiteUrl,
  isUsableAbsoluteHttpUrl,
  isSourceDueAt,
  getSelectionLimit,
  DEFAULT_CLOUDFLARE_SELECTION_LIMIT,
  DEFAULT_NODE_SELECTION_LIMIT,
} from "./selection";
export type { SelectionCandidate, SelectionSourceType } from "./selection";
