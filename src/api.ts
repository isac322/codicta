/**
 * Public library surface (RFC §12): `loadGraph(yaml)` -> `validateGraph(spec)` -> `runGraph(spec, inputs, options)`.
 * Providers are constructed and injected by the caller; nothing here reads env or config files.
 */
export {
  SUPPORTED_SCHEMA_VERSIONS,
  loadGraph,
  parseGraphSpec,
  validateGraph,
  type LoadResult,
  type ValidatedGraph,
  type ValidationResult,
} from "./spec/graph";
export { validateInputs } from "./spec/inputs";
export { getBuiltinRulesDir, listBuiltinRules, loadBuiltinRule } from "./spec/builtins";
export { ProviderError, isRetryable, type ProviderErrorKind, type ValidationError } from "./spec/errors";
export type * from "./spec/types";
export { DEFAULT_MAX_CONCURRENCY, runGraph, type RunOptions, type RunProviders } from "./runtime";
export { GitSnapshots, type SnapshotLease } from "./nodes/git-snapshots";
export type { SnapshotOptions } from "./nodes/git";
export { HttpJevProvider, type HttpJevProviderConfig } from "./providers/jev";
export { CloudflareClefProvider, type CloudflareClefProviderConfig, parseCloudflareCredential } from "./providers/jev";
export {
  ArtifactAnalyzerProvider,
  JoernAnalyzerProvider,
  checkCodictaEnvironment,
  type CheckCodictaEnvironmentOptions,
  type CodictaEnvironmentReport,
  type DependencyCheck,
  type DependencyStatus,
  type IncrementalConfig,
  type JoernAnalyzerProviderConfig,
  type JoernBuildOptions,
  type JoernLanguage,
  type PrebuildResult,
  type PrebuildSource,
} from "./providers/analyzer";
export {
  loadRepoRules,
  parseRuleRegistry,
  resolveRepoRules,
  type LoadedRepoRule,
  type RepoRulesLoadResult,
  type RuleBindingSpec,
  type RuleRegistryLoadResult,
  type RuleRegistrySpec,
} from "./spec/registry";
