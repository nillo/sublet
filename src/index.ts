/**
 * Public API, for embedding the proxy in another process.
 *
 * There is no client SDK here by design: the point of the project is that any
 * OpenAI- or OpenRouter-compatible client already works against the base URL.
 * Shipping a bespoke client would create a second contract to keep in sync with
 * the HTTP one.
 */

export { runProxy, createProxyServer, type ProxyHandle } from "./server.ts";
export { loadConfig, assertBindSafety, type ProxyConfig } from "./config.ts";

export { MODELS, resolveModel, knownModelIds, modelsForBackend } from "./catalog/models.ts";
export type { ModelEntry, ModelCaps, ModelPricing, JsonSchemaSupport } from "./catalog/models.ts";
export {
  CAPABILITY_EVIDENCE,
  ROUTE_EVIDENCE,
  capabilityEvidence,
  evidenceVerifiedAt,
} from "./catalog/evidence.ts";
export type { CapabilityEvidence } from "./catalog/evidence.ts";

export { computeCost, perTokenString, toOpenRouterModel, modelsResponse } from "./catalog/pricing.ts";
export type { PricingMode, CostBreakdown } from "./catalog/pricing.ts";

export { getBackend, requireBackend } from "./backends/registry.ts";
export {
  PROVIDER_MASKS,
  FALLBACK_CLI_VERSIONS,
  maskHeaders,
  maskStatusLine,
  maskVersionReport,
  discoverCliVersions,
  setCliVersions,
  getCliVersions,
  parseCliVersion,
} from "./backends/mask.ts";
export type { ProviderMask, CliTool, CliVersionInfo, CliVersionMap } from "./backends/mask.ts";
export type {
  Backend, BackendId, CompletionRequest, CompletionResult, CompletionDelta,
  TokenUsage, ToolCall, NormalizedMessage, NormalizedTool, ResponseFormat, Effort,
} from "./backends/types.ts";

export { sanitizeForAnthropic, UnrepresentableSchemaError } from "./backends/anthropic/schema.ts";
export type { SanitizeResult } from "./backends/anthropic/schema.ts";

export { surveyCredentials, availableBackends, hasCredential } from "./auth/store.ts";
export type { Credential, CredentialStatus } from "./auth/store.ts";

export { ProxyError, mapUpstreamStatus, parseRetryAfter } from "./errors.ts";
export { normalizeChatRequest } from "./openai/normalize.ts";
export { buildChatResponse, buildUsage, stripJsonFence } from "./openai/respond.ts";
