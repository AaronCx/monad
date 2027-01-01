// Public API
export { runChecks, listChecks } from "./api";
export type { RunChecksInput, CheckListing } from "./api";
export {
  loadConfig,
  loadConfigAtRef,
  sanitizeUntrustedConfig,
  describeDroppedConfigFields,
  UNTRUSTED_CONFIG_FIELDS,
  LASTGATE_RENAME_NOTICE,
} from "./config/loader";
export type { LoadedConfig, ConfigSource, SanitizedConfig, TrustLevel } from "./config/loader";

// Pipeline internals (steppers, meta)
export {
  runCheckPipeline,
  runChecksIterable,
  runSingleCheck,
  resolveMeta,
  formatMetaFooter,
  defaultProfileFor,
  CHECK_ORDER,
  READS_ANY_FILE_REASON,
  UNTRUSTED_SKIP_REASON,
} from "./pipeline";
export type { PipelineInput, PipelineOptions } from "./pipeline";
export { ENGINE_VERSION } from "./version";

// Config
export { parseConfig, parseConfigWithWarnings } from "./config/parser";
export type { ParsedConfig } from "./config/parser";
export { getDefaultConfig } from "./config/defaults";
export { resolveExtends } from "./config/extends";
export { collectUnknownKeyWarnings, REMOVED_KEYS, validateConfig } from "./config/schema";
export {
  parsePackRef,
  resolveBuiltinPack,
  BUILTIN_PACK_NAMES,
} from "./config/packs";
export type { PolicyPack, PackRef, PackResolver } from "./config/packs";
export {
  isPathAllowed,
  isLineIgnored,
  fingerprint,
  loadBaseline,
  writeBaseline,
  DEFAULT_BASELINE_PATH,
  LEGACY_BASELINE_PATH,
} from "./config/allowlist";

// How monad starts a program and waits for it
export { execFile, timeLimit } from "./exec-file";
export { isBunForNode, realPath, versionManagerShim } from "./exec";
export { withoutIgnorable } from "./ignorable";

// Diff + git helpers
export { parseAddedLines } from "./diff/parse";
export {
  diffBetween,
  getBranchDiff,
  getStagedDiff,
  splitPatchByFile,
  commitsBetween,
  detectDefaultBranch,
} from "./git/diff";
export { NO_LAZY_FETCH, NO_REMOTE, requireUntrustedGit, SAFE_GIT_ARGS, safeGitEnv, setGitVersion } from "./git/run";

export { readSmallFile } from "./manifest";

// Session-bound MCP surface and shared rendering
export { createChecksMcpServer, plannedCommands } from "./mcp";
export type { ChecksMcpBinding, ChecksMcpServer } from "./mcp";
export { changedSince, projectState } from "./shown";
export type { ProjectState, RefusalOf } from "./shown";
export {
  formatChecksTable,
  formatChecksMarkdown,
  describeFinding,
  findingLocation,
  findingMessage,
  findingRule,
} from "./render";

// Secret redaction for text handed beyond the secrets check (monad Link)
export { findSecretSpans, redactSecrets, redactSecretsInWindow } from "./redact";
export type { RedactionResult, SecretSpan } from "./redact";

// Checks
export { statusFromFindings } from "./checks/status";
export { detectLinter } from "./checks/lint";
export { parseTscOutput } from "./checks/typecheck";
export { parseTestCounts } from "./checks/test";

// Types
export type {
  CheckResult,
  CheckRunResults,
  CheckRunMeta,
  PipelineConfig,
  ReviewConfig,
  ChangedFile,
  CommitInfo,
  CheckStatus,
  CheckType,
  CheckProfile,
  CheckContext,
  Annotation,
  AddedLine,
  Finding,
  FindingSeverity,
} from "./types";
