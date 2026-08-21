// @genui/i18n — the shared localization runtime.
//
// Isomorphic and dependency-free: this entry point runs in the browser bundle, in
// the node server, and in the Ink TUI. Environment-specific pieces live behind
// subpath exports so a browser build never pulls in node:fs:
//
//   @genui/i18n/browser   fetch-backed loader, locale detection + persistence, Lit glue
//   @genui/i18n/node      fs-backed loader and the per-request server translator

export {
  type Catalog,
  type CatalogLoader,
  type I18nIssue,
  type I18nOptions,
  type TranslateFn,
  I18n,
  msg,
} from "./i18n.js";
export {
  type FormatParams,
  MessageSyntaxError,
  formatListWith,
  formatMessage,
  formatRelativeWith,
  isPlainMessage,
  parseMessage,
} from "./format.js";
export {
  SOURCE_LOCALE,
  fallbackChain,
  negotiateLocale,
  parseAcceptLanguage,
} from "./negotiate.js";
export { type LocaleManifest, localeLabel } from "./manifest.js";
export {
  type LocaleContext,
  type SemanticFormat,
  type SemanticFormatIssue,
  type SemanticType,
  type SemanticValue,
  SEMANTIC_TYPES,
  formatSemantic,
  isRtlLanguage,
  isSemanticType,
  localeContextFrom,
  onSemanticFormatIssue,
} from "./semantic.js";
export {
  type CatalogLookup,
  type FallbackReason,
  type LocalizedParam,
  type LocalizedValue,
  type MessageLike,
  type Resolution,
  type ResolveOptions,
  isLocalizedValue,
  keyOf,
  lookupKeyOf,
  messageOf,
  resolveLocalized,
  withMessage,
} from "./localized.js";
export {
  type EntryInput,
  type LocaleResource,
  type LocaleResourceEntry,
  type LocalizationConstraints,
  type LocalizationEntry,
  type LocalizationEntryType,
  type LocalizationSpec,
  type MessageChange,
  type ResourceStatus,
  type SpecDiff,
  classifyChange,
  diffSpecs,
  entryTypeOf,
  localizationEntry,
  localizationSpec,
  resourceStatus,
  sourceHash,
} from "./spec.js";
export { type MessageParameter, messageParameters } from "./format.js";
export {
  type KeyRecord,
  type KeyScope,
  KeyRegistry,
  mintKey,
  normalizeKeySource,
  scopeFor,
} from "./keys.js";
export {
  type ResourceIssue,
  type ResourceIssueSeverity,
  type ResourceValidation,
  stampSourceHashes,
  validateLocaleResource,
} from "./validate-resource.js";
export {
  type Glossary,
  type GlossaryTerm,
  type TerminologyFinding,
  checkTerminology,
  parseGlossary,
} from "./terminology.js";
