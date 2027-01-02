// ─────────────────────────────────────────────────────────────────────────────
// Execution transport types (used by BaseExecutor / provider adapters)
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolFunction {
  name: string;
  description: string;
  parameters: Record<string, any>; // JSON Schema object
}

export interface ToolDefinition {
  type: 'function';
  function: ToolFunction;
}

/** Opaque replay state. Persist unchanged; never render or send items to tracing.
 * Compatibility is deliberately exact provider + model + wire format. */
export interface NativeState {
  provider: string;
  model: string;
  format: 'openai-responses' | 'anthropic-content' | 'gemini-parts';
  items: any[];
  /** Persist a documented recovery choice across compatible checkpoint replay. */
  replayPolicy?: { prefixMismatchBehavior: 'drop_block' };
}

/** Public provider summary, separate from the assistant answer and opaque state. */
export interface ReasoningSummary {
  type: 'summary_text';
  text: string;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | any[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  rawParts?: any[];
  nativeState?: NativeState;
  reasoningSummary?: ReasoningSummary[];
  /** RR `release_after_read` (RUNTIME_EFFICIENCY.md Phase 2): the agent
   *  declared this tool result will be read once and dropped. Providers that
   *  support manual cache breakpoints (Anthropic) keep it out of the cached
   *  prefix so its first inclusion isn't written to cache; on other providers
   *  it's inert metadata. Set by BaseExecutor from the originating call's
   *  `release_after_read` arg. */
  releaseAfterRead?: boolean;
}

export interface ToolCall {
  id: string;
  type?: string;
  name: string;
  args: Record<string, any>;
  source?: 'system' | 'custom'; // tagged by executor before routing
}

export interface ToolResult {
  tool_call_id: string;
  content: any;
  forceNextTool?: string;
}

export interface ProviderCredentials {
  anthropic?: {
    apiKey: string;
    dangerouslyAllowBrowser?: boolean;
  };
  openai?: {
    apiKey: string;
    dangerouslyAllowBrowser?: boolean;
  };
  bedrock?: {
    region: string;
    accessKeyId?: string;
    secretAccessKey?: string;
  };
  // Azure AI Foundry's unified Model Inference API — OpenAI wire-compatible,
  // but auth is an `api-key` header + `api-version` query param scoped to a
  // per-resource endpoint, not a bearer token against a shared base URL.
  azureFoundry?: {
    apiKey: string;
    endpoint: string; // e.g. https://<resource>.services.ai.azure.com
    apiVersion?: string;
    dangerouslyAllowBrowser?: boolean;
  };
  deepseek?: OpenAICompatibleCredentials;
  google?: {
    apiKey: string;
    dangerouslyAllowBrowser?: boolean;
  };
  // OpenAI-compatible open-model hosts (Together, Fireworks, DeepInfra, …).
  // All share OpenAICompatibleExecutor; adding one is a creds entry + AiModel
  // catalog row — no new adapter code. baseURL is optional: it also resolves
  // from the provider registry or the model config's metadata.
  together?: OpenAICompatibleCredentials;
  fireworks?: OpenAICompatibleCredentials;
  deepinfra?: OpenAICompatibleCredentials;
  moonshot?: OpenAICompatibleCredentials;
  // Permit additional OpenAI-compatible providers by name without a type change
  // (satisfies "new openai-compatible provider = config + credentials only").
  [provider: string]: any;
}

export interface OpenAICompatibleCredentials {
  apiKey: string;
  /** Override the provider registry / model-metadata base URL. */
  baseURL?: string;
  dangerouslyAllowBrowser?: boolean;
}

export interface ToolHandler {
  execute: (args: any) => Promise<any>;
}

export type ToolRouter = Record<string, ToolHandler>;

export interface ToolCallCallback {
  (params: { toolCall: ToolCall; toolResponse: any }): Promise<{ abort?: boolean; pause?: boolean } | void>;
}

export interface Usage {
  inputTokens: number;           // regular (uncached) input tokens
  cacheCreationTokens: number;   // tokens written to cache (1.25× rate)
  cacheReadTokens: number;       // tokens read from cache (0.1× rate)
  outputTokens: number;
  /** Provider-reported reasoning tokens, a subset of outputTokens. Absent when
   *  the provider does not report the detail for every completed turn. */
  reasoningTokens?: number;
  /** Sum of each call's own price (tiers resolve per request, never on the run's total). */
  totalCostUSD: number;
  /** Completed turns whose provider reported no token counts. They add nothing to the counts and the cost above, which are
   *  then a minimum. Absent when every turn was measured. */
  unmeasuredTurns?: number;
}

export interface InvokeResult {
  message: Message;
  reasoningConfig?: ReasoningConfig;
  /** Provider reports of dropped or mismatched thinking, never opaque content. */
  inputTransformations?: InputTransformation[];
  prefixBindingRecovery?: PrefixBindingRecovery;
  /** What the provider counted. Absent when it reported no counts: unknown, not zero. */
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    /** Provider-reported detail; a subset of output_tokens, never an added bucket. */
    reasoning_output_tokens?: number;
  };
  /** Why the provider stopped generating, verbatim from the wire — currently
   *  supplied only by Bedrock's Converse API (`response.stopReason`), which is
   *  also where the name comes from. Undefined for providers that don't report
   *  one; callers must treat absence as "unknown", not as a normal stop.
   *
   *  This exists because Converse can report a context-window overflow as a
   *  SUCCESSFUL HTTP 200 whose stopReason is the documented enum value
   *  `model_context_window_exceeded`, with an empty output message and no error
   *  anywhere in the payload — so no error-message pattern can detect it. The
   *  string is transported UNINTERPRETED: deciding what a given stopReason
   *  means (retry, park, surface to the user) is the caller's policy, not this
   *  package's. Anthropic (`stop_reason`), Chat Completions (`finish_reason`)
   *  and Responses (`incomplete_details.reason`) report theirs here too. */
  stopReason?: string;
  /** The provider's own refusal text, verbatim, when it declined the request:
   *  Chat Completions `message.refusal`, Responses `refusal` content parts.
   *  Undefined when the provider sent none. */
  refusal?: string;
  /** Earlier chain members that failed before this one succeeded (invokeWithFallback). */
  fallbackTrail?: FallbackTrailEntry[];
}

export interface InputTransformation {
  type: string;
  path: string;
  reason: string;
}

export interface PrefixBindingRecovery {
  attempted: true;
  reason: 'prefix_binding_mismatch';
  requestedBehavior: 'drop_block';
}

/** Known request settings, not a claim about how much reasoning occurred. */
export interface ReasoningConfig {
  provider: string;
  model: string;
  source: 'provider-request';
  settings: {
    reasoning?: { effort?: string; summary?: string; context?: string };
    thinking?: { type?: string; budget_tokens?: number; display?: string; block_binding?: { prefix_mismatch_behavior?: string } };
    output_config?: { effort?: string };
    thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number; includeThoughts?: boolean };
  };
}

/** Coarse, provider-independent failure category, derived from TYPED provider
 *  errors (status / error class / machine code) — never from message text. */
export type ExecutorFailureKind =
  | 'quota'          // 429 or a provider quota/rate-limit code/class
  | 'timeout'        // idle/backstop stream abort, 408, timeout error class/code
  | 'aborted'        // the caller asked to stop
  | 'unsupported'    // 501/405/415, a provider "unsupported parameter/model" code, or a chain member skipped for lack of an executorFactory
  | 'auth'           // 401/403, AuthenticationError/PermissionDeniedError, AccessDenied codes (revoked/wrong key)
  | 'provider_error' // 5xx, overloaded, network failure
  | 'bad_request'    // other 4xx (schema, auth, tool-choice rejection, ...)
  | 'unknown';

/** One model-chain member that was tried and failed. */
export interface FallbackTrailEntry {
  provider?: string;
  model?: string;
  kind: ExecutorFailureKind;
  status?: number;
}

export interface ExecutorFailure {
  kind: ExecutorFailureKind;
  /** HTTP status of the final failing member, when the error carried one. */
  status?: number;
  /** Provider/model of the final failing member. */
  provider?: string;
  model?: string;
  /** Every member tried (in order) with its own failure kind/status. */
  fallbackTrail: FallbackTrailEntry[];
  /** Whether retrying the same request could plausibly succeed, from typed
   *  signals. `kind` alone is NOT a retry instruction: `quota` may be permanent
   *  (`insufficient_quota` => false). Undefined for `unknown`. */
  retryable?: boolean;
}

export interface ExecutionResult {
  ok: boolean;
  usage: Usage;
  result: any;
  messages: Message[];
  error?: string;
  /** Structured failure detail; present iff execution threw. `error` (the
   *  message string) is unchanged. A cancel that does not throw has no `failure`. */
  failure?: ExecutorFailure;
  /** On a SUCCESSFUL result: the members that failed before one succeeded
   *  (present only when at least one did), so quota-then-success is visible. */
  fallbackTrail?: FallbackTrailEntry[];
  paused?: boolean;
  pendingToolCall?: ToolCall;
}

export interface TracingConfig {
  enabled: boolean;
  apiUrl?: string;
  serviceKey?: string;
  promptName?: string;
  etag?: string;
  tags?: string[];
}

/**
 * One rate set: what to charge per 1M tokens in each bucket. Shared shape
 * between the model's base (flat) rates and each entry in `tiers` below —
 * see PricingTier for what "entry in tiers" means.
 */
export interface PricingRateSet {
  inputTokensPer1M: number;
  outputTokensPer1M: number;
  cacheCreationTokensPer1M?: number | null;
  cacheReadTokensPer1M?: number | null;
}

/**
 * A token-range ("cliff") pricing band. Not marginal/progressive: once a
 * request's total input tokens (cache-inclusive) exceed `thresholdInputTokens`,
 * ALL of its tokens — input, output, cache read, cache write — bill at this
 * tier's rates instead of the model's base rates. Introduced for GPT-6 Astra
 * (272,000-token threshold) but generic across any provider/model.
 */
export interface PricingTier extends PricingRateSet {
  thresholdInputTokens: number;
}

export interface ModelPricing extends PricingRateSet {
  provider: string;
  name: string;
  currency: string;
  /** Token-range pricing bands. Order doesn't matter — resolvePricingTier()
   *  picks the highest threshold exceeded regardless of array position — but
   *  ascending is the readable convention for hand-authored catalog entries.
   *  Absent/empty (every model except ones that opt in) means flat pricing —
   *  the base PricingRateSet fields above apply to every request. See
   *  resolvePricingTier() in BaseExecutor.ts for how this is resolved. */
  tiers?: PricingTier[];
}

export interface BaseExecutorConfig {
  manifest: PromptManifestV2;
  variables?: Record<string, any>;
  toolRouter?: ToolRouter;
  credentials: ProviderCredentials;
  messages?: Message[];
  onToolCall?: ToolCallCallback;
  hooks?: import('./hooks.js').HookRegistry;
  log?: (message: string, ...args: any[]) => void;
  logLevel?: 'debug' | 'info' | 'silent';
  executorFactory?: (config: BaseExecutorConfig) => Promise<any>;
  imageCache?: any;
  tracing?: TracingConfig;
  files?: Array<{
    type: string;
    image_url?: { url: string };
    input_audio?: { data: string; format: string };
  }>;
  maxMessages?: number;
  initialToolChoice?: 'auto' | 'required' | 'none' | string;
  /** Per-model pricing from the account's AiModel catalog.
   *  When provided, calculateCost() uses these rates instead of the
   *  hardcoded Sonnet fallback. Supplied by InternalExecutor (from DB)
   *  or AgntExecutor (from GET /models API). */
  modelPricing?: ModelPricing;
  /** Skip cache_control on all invoke calls for this executor.
   *  Use for one-shot calls (QA, analysts, etc.) that have no follow-up
   *  turn to benefit from a cache hit. */
  disableCache?: boolean;
  /** Epoch ms after which this executor makes no more model calls: every
   *  stream attempt's ceiling is the smaller of the absolute backstop and the
   *  time left, and once it passes no fallback model is tried. Set by a caller
   *  that must stop before a hard wall (a worker's execution timeout). */
  deadlineAt?: number;
}

export interface InvokeOptions {
  tools?: ToolDefinition[];
  tool_choice?: 'auto' | 'required' | 'none' | {
    type: 'function';
    function: { name: string };
  };
  /** Skip cache_control on this call. Use for one-shot LLM calls that have
   *  no follow-up turn to hit the cache — avoids paying the 25% write surcharge
   *  with zero benefit. Agent/Prime multi-turn runs should NOT set this. */
  disableCache?: boolean;
  /** Caller's abort signal (backend stop/timeout). Threaded to the provider's
   *  streaming call so an in-flight token stream stops cleanly. Set by
   *  BaseExecutor from its per-run AbortController (see cancel()). */
  signal?: AbortSignal;
  /** Epoch ms past which no stream attempt may run (see
   *  BaseExecutorConfig.deadlineAt). Set by BaseExecutor from its config. */
  deadlineAt?: number;
  /** Whole-attempt retries the stream may spend IN PLACE on an idle stall.
   *  Set by invokeWithFallback: 0 when a fallback model follows (the stall
   *  moves straight to it), the default when this is the last one. */
  idleRetries?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// V2 Prompt Manifest types
// ─────────────────────────────────────────────────────────────────────────────

/** Leaf condition: variable op value */
export interface LeafCondition {
  variable: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'exists' | 'not_exists';
  value?: any;
}

/** Compound condition: AND / OR / NOT of nested conditions */
export interface CompoundCondition {
  operator: 'AND' | 'OR' | 'NOT';
  rules: Condition[];
}

export type Condition = LeafCondition | CompoundCondition;

/** Variable definition in v2 manifest */
export interface V2VariableDef {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'enum' | 'file';
  description?: string;
  required?: boolean;
  source?: 'caller' | 'agnt_memory' | 'agnt_chats' | 'agnt_integration' | 'system';
  enumValues?: string[];
  defaultValue?: any;
  testValues?: any[];
  condition?: Condition | null;
}

/** A single block within a PromptFile */
export interface PromptBlock {
  type: 'text' | 'heading' | 'divider' | 'variable' | 'component_ref' | 'assistant_ref' | 'skill_ref';
  order: number;
  condition?: Condition | null;
  // text / heading
  name?: string;
  content?: string;
  headingLevel?: number;
  // variable
  variableKey?: string;
  // component_ref
  componentName?: string;
  // assistant_ref
  assistantName?: string;
  // skill_ref
  skillName?: string;
  scenarioName?: string;
}

/** A PromptFile (section) in the v2 manifest */
export interface V2PromptFile {
  section: 'system' | 'messages';
  name: string;
  description?: string;
  order: number;
  condition?: Condition | null;
  blocks: PromptBlock[];
}

/** Tool definition with optional condition */
export interface V2ToolDef {
  name: string;
  description?: string;
  whenToUse?: string;
  parameters?: Record<string, any>;
  condition?: Condition | null;
  metadata?: Record<string, any>;
}

/** Model config in v2 manifest */
export interface V2ModelConfig {
  provider: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  weight?: number;
  fallbackOrder?: number;
  condition?: Condition | null;
  metadata?: Record<string, any>;
}

/** Dependency reference (by name, not DB id) */
export interface DependencyRef {
  type: 'component' | 'assistant' | 'skill';
  name: string;
}

/** Resolved component for portability */
export interface ResolvedComponent {
  name: string;
  description?: string;
  whenToUse?: string;
  tags?: string[];
  content?: string | null;
}

/** Resolved assistant for portability */
export interface ResolvedAssistant {
  name: string;
  description?: string;
  whenToUse?: string;
  tags?: string[];
  content?: string | null;
  blocks?: PromptBlock[] | null;
}

/** Resolved skill scenario */
export interface ResolvedScenario {
  name: string;
  description?: string;
  content?: string;
}

/** Resolved skill for portability */
export interface ResolvedSkill {
  name: string;
  description?: string;
  whenToUse?: string;
  tags?: string[];
  content?: string | null;
  scenarios?: ResolvedScenario[];
}

/** Resolved dependencies embedded in exported manifests */
export interface ResolvedDependencies {
  components: ResolvedComponent[];
  assistants: ResolvedAssistant[];
  skills: ResolvedSkill[];
}

/** The v2 manifest spec */
export interface V2Spec {
  routingStrategy: 'fallback' | 'random' | 'conditional' | 'conditional_with_fallback';
  enableToolCalls: boolean;
  variables: V2VariableDef[];
  files: V2PromptFile[];
  tools: V2ToolDef[];
  models: V2ModelConfig[];
  dependencies: DependencyRef[];
}

/** Top-level metadata */
export interface V2Metadata {
  name: string;
  title: string;
  description: string;
  type?: string;
  visibility?: 'private' | 'unlisted' | 'listed' | 'system';
  contentVisibility?: 'transparent' | 'opaque';
  author?: string;
  tags?: string[];
  version?: number;
  etag?: string;
  publishedAt?: string;
  createdAt?: string;
}

/** Full v2 PromptManifest envelope */
export interface PromptManifestV2 {
  $schema: 'https://agnt.ai/schemas/manifest/v2.json';
  kind: 'PromptManifest';
  apiVersion: 'v2';
  metadata: V2Metadata;
  spec: V2Spec;
  resolvedDependencies?: ResolvedDependencies;
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenClaw interop types (re-exported from openclawAdapter)
// ─────────────────────────────────────────────────────────────────────────────

export type {
  OpenClawContentBlock,
  OpenClawToolResult,
  OpenClawToolDefinition,
} from './openclawAdapter.js';

// Shared config — exported from @agnt-sdk/config
export type { AgntConfig } from '@agnt-sdk/config';
