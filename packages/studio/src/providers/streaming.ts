/**
 * streaming.ts — shared streaming orchestration for the provider adapters.
 *
 * WHY: model responses used to be awaited as a single non-streamed completion,
 * so the SDK's per-attempt `timeout` measured *total* time-to-complete. A
 * legitimately long-but-progressing response (a full slide deck, a long report)
 * could exceed that ceiling, get retried — re-sending the whole prompt and
 * re-billing each attempt — and eventually fail as "Request timed out".
 *
 * Streaming removes the ceiling: we consume the provider's token stream and
 * reset an INTER-CHUNK IDLE timer on every event. A response that keeps making
 * progress never times out no matter how long it runs; only a genuinely STALLED
 * stream (no token for `idleTimeoutMs`) is aborted and retried. A generous
 * ABSOLUTE BACKSTOP guards the pathological "one token every 59 s forever" case.
 *
 * This module owns the timeout/abort/retry *orchestration* (provider-agnostic).
 * Each provider adapter owns its SDK-specific stream consumption and assembles
 * the SAME final response object its non-streamed path produced — so the
 * executor's consumption (and token accounting) is byte-for-byte unchanged.
 */

/** No token for this long → the stream is stalled; abort + retry the attempt. */
export const STREAM_IDLE_TIMEOUT_MS =
  Number(process.env.AGNT_STREAM_IDLE_TIMEOUT_MS) || 60_000;

/** Absolute per-attempt ceiling. Only the pathological dribble case reaches it;
 *  a steadily-streaming multi-minute response never does. Never retried on the
 *  same model. A caller that passes `deadlineAt` gets the next model instead
 *  (the deadline lowers this ceiling to the time left and stops the hops once
 *  it passes); without one it ends the turn, so the chain cannot multiply it.
 *  Comfortably above any legitimate single-turn duration. */
export const STREAM_ABSOLUTE_BACKSTOP_MS =
  Number(process.env.AGNT_STREAM_BACKSTOP_MS) || 600_000;

/** Whole-attempt retries on a transient mid-stream failure (network drop, 5xx
 *  after the stream opened), and on an idle stall when no fallback model
 *  follows. Matches the pre-existing retry budget. */
export const STREAM_MAX_RETRIES = Number(process.env.AGNT_STREAM_MAX_RETRIES) || 3;

export type StreamAbortReason = 'idle' | 'backstop' | 'deadline' | 'external';

/** Raised when the guard aborts a stream. `reason` decides what happens next:
 *  `idle` and `backstop` are the model's fault (move to the next model; the
 *  backstop only under a caller deadline);
 *  `deadline` (the caller's wall) and `external` (the caller's stop) are
 *  terminal. */
export class StreamAbortError extends Error {
  reason: StreamAbortReason;
  constructor(reason: StreamAbortReason, message: string) {
    super(message);
    this.name = 'StreamAbortError';
    this.reason = reason;
  }
}

export interface StreamGuard {
  /** Pass to the provider SDK's stream call; aborts on idle/backstop/external. */
  readonly signal: AbortSignal;
  /** Call on every stream event/chunk to reset the idle timer. */
  bump(): void;
  /** Why the guard aborted, or null if it hasn't. */
  reason(): StreamAbortReason | null;
  /** Clear all timers + listeners. Idempotent; always call in a finally. */
  dispose(): void;
}

export interface StreamGuardOptions {
  idleTimeoutMs?: number;
  backstopMs?: number;
  /** Epoch ms of the caller's wall. The attempt's ceiling is the smaller of
   *  `backstopMs` and the time left; reaching it aborts with `deadline`. */
  deadlineAt?: number;
  /** The caller's AbortSignal (backend stop/timeout). Aborts the stream with
   *  reason `external` — terminal, never retried. */
  externalSignal?: AbortSignal;
}

function unref(t: any): void {
  // Don't let the idle/backstop timer keep the event loop (or a Lambda) alive.
  if (t && typeof t.unref === 'function') t.unref();
}

/**
 * Build an abort guard around a single stream attempt: an idle timer reset by
 * `bump()`, an absolute backstop, and linkage to an optional external signal.
 */
export function createStreamGuard(opts: StreamGuardOptions = {}): StreamGuard {
  const idleMs = opts.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const backstopMs = opts.backstopMs ?? STREAM_ABSOLUTE_BACKSTOP_MS;
  const controller = new AbortController();
  let abortedReason: StreamAbortReason | null = null;
  let idleTimer: any = null;
  let backstopTimer: any = null;
  let externalCleanup: (() => void) | null = null;

  const abort = (reason: StreamAbortReason): void => {
    if (abortedReason) return; // first reason wins
    abortedReason = reason;
    clearTimers();
    controller.abort();
  };

  const clearTimers = (): void => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (backstopTimer) { clearTimeout(backstopTimer); backstopTimer = null; }
  };

  const bump = (): void => {
    if (abortedReason) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort('idle'), idleMs);
    unref(idleTimer);
  };

  // One ceiling timer: the backstop, or the caller's deadline when that comes
  // first (it then names the abort, so the executor knows not to hop).
  const leftMs = Number.isFinite(opts.deadlineAt) ? (opts.deadlineAt as number) - Date.now() : Infinity;
  const ceiling: StreamAbortReason = leftMs <= backstopMs ? 'deadline' : 'backstop';
  backstopTimer = setTimeout(() => abort(ceiling), Math.max(0, Math.min(backstopMs, leftMs)));
  unref(backstopTimer);

  if (opts.externalSignal) {
    const ext = opts.externalSignal;
    if (ext.aborted) {
      abort('external');
    } else {
      const onAbort = () => abort('external');
      ext.addEventListener('abort', onAbort, { once: true });
      externalCleanup = () => ext.removeEventListener('abort', onAbort);
    }
  }

  bump(); // arm the idle timer for the connection-open window

  return {
    signal: controller.signal,
    bump,
    reason: () => abortedReason,
    dispose: () => {
      clearTimers();
      if (externalCleanup) { externalCleanup(); externalCleanup = null; }
    },
  };
}

/** True for the abort error a provider SDK throws when we call `controller.abort()`. */
export function isAbortError(err: any): boolean {
  const name = err?.name ?? err?.constructor?.name;
  if (name === 'AbortError' || name === 'APIUserAbortError') return true;
  return typeof err?.message === 'string' && /\baborted\b/i.test(err.message);
}

export interface StreamRetryOptions {
  maxRetries?: number;
  /** In-place retries on an idle stall (default: `maxRetries - 1`). The
   *  executor passes 0 when a fallback model follows, so a stalled model is
   *  left on its FIRST stall instead of being waited out three times. */
  idleRetries?: number;
  idleTimeoutMs?: number;
  backstopMs?: number;
  /** Epoch ms of the caller's wall (see StreamGuardOptions.deadlineAt). No
   *  attempt starts past it. */
  deadlineAt?: number;
  externalSignal?: AbortSignal;
  /** Classify a NON-abort mid-stream error as transient (retry) vs fatal. */
  isRetryable?: (err: any) => boolean;
  log?: (message: string) => void;
}

/**
 * Run one stream `attempt` with a fresh guard, retrying the WHOLE prompt on a
 * transient failure (a caller-classified retryable error, or an idle stall
 * while `idleRetries` lasts). The partial output is discarded on failure.
 * Backstop, deadline and external aborts are never retried here. Bounded by
 * `maxRetries`.
 */
export async function streamWithRetry<T>(
  attempt: (guard: StreamGuard) => Promise<T>,
  opts: StreamRetryOptions = {}
): Promise<T> {
  const maxRetries = opts.maxRetries ?? STREAM_MAX_RETRIES;
  const isRetryable = opts.isRetryable ?? (() => true);
  let idleRetriesLeft = opts.idleRetries ?? maxRetries - 1;
  let lastError: any;

  for (let i = 0; i < maxRetries; i++) {
    if (opts.externalSignal?.aborted) {
      throw new StreamAbortError('external', '[streaming] aborted before attempt');
    }
    if (Number.isFinite(opts.deadlineAt) && Date.now() >= (opts.deadlineAt as number)) {
      throw new StreamAbortError('deadline', '[streaming] deadline passed before attempt');
    }
    const guard = createStreamGuard({
      idleTimeoutMs: opts.idleTimeoutMs,
      backstopMs: opts.backstopMs,
      deadlineAt: opts.deadlineAt,
      externalSignal: opts.externalSignal,
    });
    try {
      return await attempt(guard);
    } catch (err: any) {
      // Map a guard-triggered abort to a typed error carrying its reason.
      //
      // Keyed on the GUARD's own record that it fired, NOT on the shape of the
      // error the SDK happened to throw. Provider SDKs do not agree on what an
      // aborted stream looks like: Anthropic throws APIUserAbortError and
      // Google throws GoogleGenerativeAIAbortError (both match isAbortError),
      // but the OpenAI SDK SWALLOWS the abort — it catches AbortError and
      // returns from the iterator (openai/src/streaming.ts), so the two
      // OpenAI consumers below see a truncated stream and throw a plain Error
      // ("stream ended without a terminal response event" / "... before a
      // finish_reason") that isAbortError does not match.
      //
      // That made the old `reason && isAbortError(err)` conjunct silently drop
      // the mapping on the entire OpenAI path — the platform's primary models.
      // Downstream, both consumers of `reason` then behaved as if a deliberate
      // abort were an ordinary failure: the terminal check below let a
      // backstop/external abort be retried in place, and BaseExecutor's
      // isFallbackEligible let it walk the whole model-fallback chain (3
      // models x a 10-minute backstop = 30 min, well past the worker's 14-min
      // checkpoint — a bounded failure turned into a killed run).
      //
      // Once the guard has aborted, the request is being torn down, so any
      // error surfacing from that attempt is a consequence of the abort;
      // `reason` alone is the trustworthy signal. The original error is kept
      // as `cause` so the underlying fault is never lost for debugging.
      const reason = guard.reason();
      const mapped = reason
        ? Object.assign(
            new StreamAbortError(reason, `[streaming] stream aborted: ${reason}`),
            { cause: err }
          )
        : err;
      lastError = mapped;

      // Never retried here: the caller asked to stop or hit its wall, or the
      // stream dribbled to the backstop (the next model is the executor's call).
      if (mapped instanceof StreamAbortError && mapped.reason !== 'idle') {
        throw mapped;
      }
      // An idle stall is retried in place only while idleRetries lasts: with a
      // fallback model behind this one the executor passes 0, so a model that
      // has gone slow for everyone is left on its first stall (2026-10-19:
      // three 60 s waits on the same stalled model per turn, then the hop).
      const retryable =
        mapped instanceof StreamAbortError ? idleRetriesLeft-- > 0 : isRetryable(mapped);
      if (!retryable || i === maxRetries - 1) throw mapped;
      opts.log?.(
        `[streaming] attempt ${i + 1}/${maxRetries} failed (${mapped?.message ?? mapped}) — discarding partial, retrying`
      );
    } finally {
      guard.dispose();
    }
  }
  throw lastError;
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI-compatible stream consumer (shared by OpenAI + DeepSeek adapters)
// ─────────────────────────────────────────────────────────────────────────────

/** The subset of an OpenAI chat completion the executor consumes. Assembling
 *  the stream back into this shape lets the non-streamed extraction run
 *  unchanged. */
export interface OpenAICompletionLike {
  choices: Array<{
    message: {
      role: string;
      content: string | null;
      /** Reasoning models (Qwen, DeepSeek-R1) served over the OpenAI-compatible
       *  wire stream their chain-of-thought — and sometimes their ENTIRE final
       *  answer — here instead of in `content`. Preserved separately so the
       *  executor can fall back to it when `content` comes back empty on a
       *  productive `stop` turn. Undefined for providers that never emit it. */
      reasoning_content?: string | null;
      /** The model's refusal text (`delta.refusal` when streamed). */
      refusal?: string | null;
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: any;
}

/**
 * Fold an OpenAI (or OpenAI-compatible) chat completion STREAM back into the
 * non-streamed completion shape.
 *
 * Deltas arrive fragmented: `content` in pieces, and each tool call as an
 * index-keyed run of deltas — the id + function.name usually in the first, the
 * JSON `arguments` string across many. We reassemble per index and join in
 * index order. Usage arrives on the final chunk (requires
 * `stream_options.include_usage: true`).
 *
 * Throws when `guard` aborted the stream before its finish_reason: the OpenAI SDK
 * ends the iterator quietly on an abort, so half an answer would otherwise look
 * finished. `streamWithRetry` turns the throw into the typed StreamAbortError. A
 * guard that fires after the finish_reason (only usage or [DONE] was pending)
 * leaves a complete answer, which is returned.
 */
export async function consumeOpenAIStream(
  stream: AsyncIterable<any>,
  guard: Pick<StreamGuard, 'bump' | 'reason'>
): Promise<OpenAICompletionLike> {
  let role = 'assistant';
  let content = '';
  let sawContent = false;
  // Reasoning models stream chain-of-thought (and sometimes the whole answer)
  // in `delta.reasoning_content`. Accumulate it separately; the executor decides
  // whether to promote it to content. Guarded so providers that never send the
  // field cost nothing. See openaiCompatible.ts #resolveReasoningFallback.
  let reasoning = '';
  let sawReasoning = false;
  let usage: any = undefined;
  let refusal = '';
  let finishReason: string | undefined;
  const byIndex = new Map<number, { id: string; name: string; args: string }>();

  for await (const chunk of stream) {
    guard.bump();
    const choice = chunk?.choices?.[0];
    if (choice) {
      const delta = choice.delta || {};
      if (delta.role) role = delta.role;
      if (typeof delta.content === 'string') {
        content += delta.content;
        sawContent = true;
      }
      if (typeof delta.reasoning_content === 'string') {
        reasoning += delta.reasoning_content;
        sawReasoning = true;
      }
      if (typeof delta.refusal === 'string') refusal += delta.refusal;
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          let acc = byIndex.get(idx);
          if (!acc) { acc = { id: '', name: '', args: '' }; byIndex.set(idx, acc); }
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') acc.args += tc.function.arguments;
        }
      }
    }
    // Usage rides its own final chunk (choices may be empty there).
    if (chunk?.usage) usage = chunk.usage;
  }

  // A missing finish_reason alone is not an error: not every OpenAI-compatible
  // host promises one (Fireworks' schema leaves it optional).
  if (!finishReason && guard.reason()) {
    throw new Error('[chat] stream ended before a finish_reason');
  }

  const tool_calls = byIndex.size
    ? [...byIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        // Default empty args to "{}" — a zero-arg tool call may stream an id+name
        // with no `arguments` fragment (real OpenAI always sends "{}", but
        // DeepSeek / OpenAI-compatible endpoints may not). The downstream
        // extractor does JSON.parse(arguments), which throws on "". Mirror the
        // non-streamed shape so a no-arg tool call parses to {} instead of crashing.
        .map(([, v]) => ({ id: v.id, type: 'function' as const, function: { name: v.name, arguments: v.args || '{}' } }))
    : undefined;

  return {
    // Mirror the non-streamed shape: content is null when the turn is tool-only.
    // reasoning_content is carried through (undefined when never seen) so the
    // executor's fallback runs identically for streamed and buffered responses.
    choices: [{
      message: {
        role,
        content: sawContent ? content : (tool_calls ? null : ''),
        reasoning_content: sawReasoning ? reasoning : undefined,
        ...(refusal ? { refusal } : {}),
        tool_calls,
      },
      ...(finishReason ? { finish_reason: finishReason } : {}),
    }],
    usage,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI Responses API stream consumer (reasoning-family models: o-series, gpt-5.x)
// ─────────────────────────────────────────────────────────────────────────────

/** The subset of an OpenAI `Response` (the /v1/responses object) the executor
 *  consumes. The streamed events are folded back into this final-object shape so
 *  the non-streamed output/usage extraction runs against one representation. */
export interface OpenAIResponsesLike {
  /** Output items: assistant `message`s (content parts) and `function_call`s. */
  output?: any[];
  usage?: any;
  status?: string;
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
}

/**
 * Fold an OpenAI Responses API STREAM back into the terminal `Response` object.
 *
 * The Responses stream emits many fine-grained events (`response.output_text.
 * delta`, `response.function_call_arguments.delta`, …), but every run ends with
 * a single terminal event — `response.completed`, `response.incomplete`, or
 * `response.failed` — whose `.response` field carries the FULLY-assembled output
 * items + usage. Rather than reassemble deltas by hand (as the chat-completions
 * consumer must), we bump the idle guard on every event and return that terminal
 * `Response`. `response.incomplete` (e.g. hit `max_output_tokens`) is a real
 * partial result and is returned as-is; only `failed`/`error`/no-terminal-event
 * throw so `streamWithRetry` can retry the whole prompt.
 */
export async function consumeOpenAIResponsesStream(
  stream: AsyncIterable<any>,
  bump: () => void
): Promise<OpenAIResponsesLike> {
  let final: OpenAIResponsesLike | null = null;
  let streamError: any = null;

  for await (const event of stream) {
    bump();
    const type = event?.type;
    if (
      type === 'response.completed' ||
      type === 'response.incomplete' ||
      type === 'response.failed'
    ) {
      if (event.response) final = event.response as OpenAIResponsesLike;
    } else if (type === 'error') {
      // A top-level stream error event (rare); remember it for the throw below.
      streamError = event;
    }
  }

  if (!final) {
    const detail = streamError
      ? `: ${streamError?.message ?? JSON.stringify(streamError)}`
      : '';
    throw new Error(`[responses] stream ended without a terminal response event${detail}`);
  }

  if (final.status === 'failed' || final.error) {
    throw new Error(`[responses] response failed: ${final.error?.message ?? 'unknown error'}`);
  }

  return final;
}
