/**
 * GoogleExecutor - Provider adapter for Google Gemini models
 *
 * Uses native @google/generative-ai SDK
 */

import { GoogleGenerativeAI, Content, Part, FunctionDeclaration, Tool } from '@google/generative-ai';
import BaseExecutor from '../BaseExecutor.js';
import { systemText } from './systemContent.js';
import { nativeItems, legacyParts, requestReasoningConfig, GEMINI_IMPORTED_HISTORY_SIGNATURE } from './nativeState.js';
import { geminiThinkingConfig } from './geminiThinking.js';
import type { BaseExecutorConfig, Message, InvokeOptions, InvokeResult, InputTransformation } from '../types.js';
import { fileToGeminiPart } from './fileAttachment.js';
import { streamWithRetry, STREAM_ABSOLUTE_BACKSTOP_MS } from './streaming.js';

/**
 * A value of any type, null included, as Gemini's Schema says it. Each branch has a type, and a schema with `anyOf` has
 * none of its own; null is `nullable`, the form Google's `@google/genai` turns a null branch into. A Schema cannot
 * refer to itself, so arrays nest `arrays` deep.
 */
const anyValue = (arrays: number): any => ({
  anyOf: [
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'object' },
    ...(arrays > 0 ? [{ type: 'array', items: anyValue(arrays - 1) }] : []),
  ],
  nullable: true,
});
const ANY_VALUE = anyValue(2);

/**
 * Gemini wants a type on every schema: a cleaned one that says nothing of its value (`{}`, or only fields the cleaner
 * leaves out) takes any value, as JSON Schema reads it, and keeps its description.
 */
const withValue = (schema: any): any =>
  ['type', 'enum', 'properties', 'required', 'items', 'anyOf', 'oneOf', 'allOf'].some((key) => key in schema) ? schema : { ...ANY_VALUE, ...schema };

export default class GoogleExecutor extends BaseExecutor {
  private client: GoogleGenerativeAI;

  constructor(config: BaseExecutorConfig) {
    super(config);

    // Get Google credentials
    const googleCreds = this.credentials.google;
    if (!googleCreds) {
      throw new Error('[GoogleExecutor] credentials.google is required');
    }
    if (!googleCreds.apiKey) {
      throw new Error('[GoogleExecutor] credentials.google.apiKey is required');
    }

    // Browser safety check
    const isBrowser = typeof globalThis !== 'undefined' &&
                      typeof (globalThis as any).window !== 'undefined';
    if (isBrowser && !googleCreds.dangerouslyAllowBrowser) {
      throw new Error(
        '[GoogleExecutor] Using API keys in the browser is unsafe. ' +
        'Set dangerouslyAllowBrowser: true in credentials.google to acknowledge the risk.'
      );
    }

    // Initialize Google client
    this.client = new GoogleGenerativeAI(googleCreds.apiKey);

    this.log(`[GoogleExecutor] Initialized with model: ${this.model}`);
  }

  /**
   * Invoke Google Gemini API
   * Returns: { message: { role, content, tool_calls }, usage: { input_tokens, output_tokens } }
   */
  async invoke(messages: Message[], options: InvokeOptions = {}): Promise<InvokeResult> {
    // Extract provider-specific parameters from model config
    const providerParams = this.#extractProviderParams();

    // Format messages for Gemini (separate system from conversation)
    const { systemInstruction, contents, inputTransformations } = this.#formatMessages(messages);

    // Build model config
    const modelConfig: any = {
      ...providerParams
    };

    // Add tools if provided
    if (options.tools && options.tools.length > 0) {
      const tools = this.#formatTools(options.tools);
      modelConfig.tools = tools;

      // Unlike every other adapter, this only recognized the bare string
      // 'required' — a named forced choice (the OpenAI-shape object
      // BaseExecutor.normalizeToolChoice produces, e.g. `initialToolChoice:
      // 'submit_review'`) silently left toolConfig unset, so Gemini defaulted
      // to AUTO and could answer in prose with no error.
      if (options.tool_choice && options.tool_choice !== 'auto') {
        const forcedName = this.#extractForcedToolName(options.tool_choice);
        modelConfig.toolConfig = {
          // mode 'ANY' still allows parallel calls; allowedFunctionNames pins
          // it to the one forced tool when a specific name was given.
          functionCallingConfig: forcedName
            ? { mode: 'ANY', allowedFunctionNames: [forcedName] }
            : { mode: 'ANY' }
        };
      }
    }

    // Get generative model
    const model = this.client.getGenerativeModel({
      model: this.model,
      systemInstruction,
      ...modelConfig
    });

    this.log('[GoogleExecutor] Invoking:', {
      model: this.model,
      temperature: providerParams.temperature,
      topP: providerParams.topP,
      tools: options.tools?.length || 0
    });

    // Call Gemini API — STREAMED. Iterating `result.stream` bumps the idle timer
    // per chunk; `result.response` then resolves to the aggregated
    // GenerateContentResponse used for content/toolCalls/usage extraction below.
    // A mid-stream failure discards the partial and retries the whole prompt. The
    // requestOptions timeout is the SDK's own total cap (set to the streaming
    // backstop); the idle timeout is operative.
    //
    // We ALSO collect the raw per-chunk parts. The SDK's response aggregator
    // (aggregateResponses) rebuilds each part copying only text/functionCall/
    // executableCode/codeExecutionResult — it DROPS `thought`/`thoughtSignature`.
    // The non-streamed path returned the raw candidate parts with the signature
    // intact, and `rawParts` exists precisely to echo thought parts back verbatim
    // on later turns (required by Gemini thinking models). So rawParts must come
    // from the raw stream chunks, not the stripped aggregate.
    const { response, streamedParts } = await streamWithRetry(
      async (guard) => {
        const result = await model.generateContentStream(
          { contents },
          { signal: guard.signal, timeout: STREAM_ABSOLUTE_BACKSTOP_MS }
        );
        // The SDK reads the stream twice: a stall, a stop or a break also rejects `response`, which the loop below
        // leaves before awaiting. The error itself still reaches the retry, from the loop or from the await.
        result.response.catch(() => {});
        const streamedParts: any[] = [];
        for await (const chunk of result.stream) {
          guard.bump();
          const parts = (chunk as any)?.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) streamedParts.push(...parts);
        }
        return { response: await result.response, streamedParts };
      },
      {
        externalSignal: options.signal,
        deadlineAt: options.deadlineAt,
        idleRetries: options.idleRetries,
        isRetryable: (err) => this.isRetryableError(err),
        log: (m) => this.log(m),
      }
    );

    const candidate = response.candidates?.[0];

    if (!candidate) {
      throw new Error('[GoogleExecutor] No candidate in response');
    }

    // Extract content and tool calls
    const rawParts = streamedParts.length > 0 ? streamedParts : (candidate.content.parts ?? []);
    // The old SDK aggregate strips thought flags as well as signatures. Extract
    // both answer and summaries from the same raw parts we preserve for replay.
    const textContent = this.#extractTextContent({ ...candidate.content, parts: rawParts });
    const toolCalls = this.#extractToolCalls({ ...candidate.content, parts: rawParts });
    const reasoningSummary = rawParts.filter((part: any) => part.thought === true && typeof part.text === 'string')
      .map((part: any) => ({ type: 'summary_text' as const, text: part.text }));

    // Extract usage
    // Include thoughtsTokenCount (Gemini 2.5+) in output tokens since it's generated reasoning
    const metadata = response.usageMetadata as any;
    const thoughtsTokens = metadata?.thoughtsTokenCount;
    // Google's promptTokenCount INCLUDES cachedContentTokenCount (the cached
    // count is a subset), unlike Anthropic where input_tokens excludes cache.
    // Subtract the cached tokens out so input_tokens is the UNCACHED count,
    // keeping the four usage buckets disjoint across all providers. The pipeline
    // recovers the inclusive total by summation (input + cache_read +
    // cache_creation) and charges cost per disjoint bucket — so cache reads must
    // not also live inside input_tokens or they get charged twice.
    const cachedTokens = metadata?.cachedContentTokenCount ?? 0;
    const promptTokens = response.usageMetadata?.promptTokenCount || 0;
    const usage = {
      input_tokens: Math.max(0, promptTokens - cachedTokens),
      output_tokens: (response.usageMetadata?.candidatesTokenCount || 0) + (thoughtsTokens ?? 0),
      cache_read_input_tokens: cachedTokens,
      cache_creation_input_tokens: 0,
      ...(typeof thoughtsTokens === 'number' ? { reasoning_output_tokens: thoughtsTokens } : {})
    };

    // rawParts preserves thought parts (incl. thoughtSignature) so they can be
    // echoed back verbatim in subsequent turns — required by Gemini thinking
    // models. Prefer the raw stream chunks (signature intact); fall back to the
    // aggregated candidate parts only if the stream yielded none.
    return {
      reasoningConfig: requestReasoningConfig(this.provider, this.model, modelConfig),
      ...(inputTransformations.length ? { inputTransformations } : {}),
      message: {
        role: 'assistant',
        content: textContent,
        tool_calls: toolCalls,
        rawParts,
        nativeState: { provider: this.provider, model: this.model, format: 'gemini-parts', items: rawParts },
        ...(reasoningSummary.length ? { reasoningSummary } : {})
      },
      usage
    };
  }

  /**
   * Check if message has tool calls
   */
  hasToolCalls(message: Message): boolean {
    return Boolean(message?.tool_calls && message.tool_calls.length > 0);
  }

  /**
   * Format messages for Gemini API
   * Gemini expects: systemInstruction (string) + contents (Content[])
   * Content = { role: 'user' | 'model', parts: Part[] }
   */
  #formatMessages(messages: Message[]): { systemInstruction?: string; contents: Content[]; inputTransformations: InputTransformation[] } {
    const systemMessages = messages.filter(m => m.role === 'system');
    const systemInstruction = systemMessages.map(m => systemText(m.content)).join('\n\n');

    const contents: Content[] = [];
    const inputTransformations: InputTransformation[] = [];

    for (const msg of messages) {
      // Skip system messages (handled separately)
      if (msg.role === 'system') {
        continue;
      }

      // Handle tool messages
      if (msg.role === 'tool') {
        // For Google, tool_call_id IS the function name (we set id = name in extractToolCalls)
        const toolName = msg.tool_call_id || msg.name || 'unknown';

        // Gemini requires functionResponse.response to be an OBJECT (not an
        // array, primitive, or bare string). The tool result is usually a
        // JSON-stringified value, but not guaranteed valid single JSON — a tool
        // can return plain text, concatenated chunks, or a truncated payload.
        // A bare JSON.parse there throws and kills the whole run ("Unexpected
        // non-whitespace character after JSON…"), so parse defensively and wrap
        // whatever we get into an object.
        let response: Record<string, any>;
        try {
          const parsed = JSON.parse(msg.content as string);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            response = parsed;
          } else {
            response = { result: parsed }; // array or primitive
          }
        } catch {
          response = { result: msg.content }; // not valid JSON — pass the raw text through
        }

        // Tool results go back under role 'user'. The Gemini API rejects role 'function' outright on every current
        // model ("Role 'function' is not supported. Please use a valid role: user, model."), so a run died on the
        // turn after its first tool call. The results of one turn's parallel calls share a single user content,
        // right after the model content that made the calls (Gemini's documented function-calling shape).
        const part = { functionResponse: { name: toolName, response } };
        const prev = contents[contents.length - 1];
        if (prev?.role === 'user' && prev.parts.length > 0 && prev.parts.every((p: any) => p?.functionResponse)) {
          prev.parts.push(part);
        } else {
          contents.push({ role: 'user', parts: [part] });
        }
        continue;
      }

      const replay = nativeItems(msg, this.provider, this.model, 'gemini-parts') ?? legacyParts(msg, 'gemini-parts');
      if (msg.role === 'assistant' && replay) {
        replay.forEach((part, index) => {
          if (part.thoughtSignature === GEMINI_IMPORTED_HISTORY_SIGNATURE) inputTransformations.push({ type: 'imported_history', path: `contents.${contents.length}.parts.${index}`, reason: 'canonical_tool_history_changed' });
        });
        contents.push({ role: 'model', parts: replay });
        continue;
      }

      // Handle assistant messages with tool_calls
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        // Fallback: reconstruct from tool_calls (non-thinking models)
        const parts: Part[] = [];

        if (msg.content) {
          parts.push({
            text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
          });
        }

        for (const toolCall of msg.tool_calls) {
          parts.push({
            functionCall: {
              name: toolCall.name,
              args: toolCall.args
            }
          });
        }

        contents.push({ role: 'model', parts });
        continue;
      }

      // Handle regular user/assistant messages
      const role = msg.role === 'assistant' ? 'model' : 'user';

      if (typeof msg.content === 'string') {
        contents.push({
          role,
          parts: [{ text: msg.content }]
        });
      } else if (Array.isArray(msg.content)) {
        // Handle multimodal content
        const parts = this.#formatMultimodalContent(msg.content);
        contents.push({
          role,
          parts
        });
      }
    }

    return {
      systemInstruction: systemInstruction || undefined,
      contents,
      inputTransformations
    };
  }

  /**
   * Format multimodal content (text + images)
   */
  #formatMultimodalContent(content: any[]): Part[] {
    const parts: Part[] = [];

    for (const item of content) {
      if (item.type === 'text') {
        parts.push({ text: item.text });
      } else if (item.type === 'image_url') {
        // Gemini expects inline data
        const imageUrl = item.image_url?.url || item.image_url;
        if (imageUrl.startsWith('data:')) {
          // Extract base64 data
          const match = imageUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: match[1],
                data: match[2]
              }
            });
          }
        }
      } else if (item.type === 'file') {
        // Cross-provider file block (e.g. PDF) → Gemini inline data.
        const part = fileToGeminiPart(item);
        if (part) parts.push(part);
      }
    }

    return parts;
  }

  // Handles both the normalized OpenAI shape and the Anthropic shape, since
  // a cross-provider fallback chain can hand this either one.

  #extractForcedToolName(toolChoice: any): string | null {
    if (!toolChoice || typeof toolChoice === 'string') return null;
    if (toolChoice.type === 'function' && toolChoice.function?.name) return toolChoice.function.name;
    if (toolChoice.type === 'tool' && toolChoice.name) return toolChoice.name;
    return null;
  }

  /**
   * Format tools for Gemini
   * Gemini expects: { functionDeclarations: FunctionDeclaration[] }[]
   */
  #formatTools(tools: any[]): Tool[] {
    const functionDeclarations: FunctionDeclaration[] = [];

    for (const tool of tools) {
      let functionDef: any;

      // OpenAI format: { type: "function", function: { name, description, parameters } }
      if (tool.type === 'function' && tool.function) {
        functionDef = {
          name: tool.function.name,
          description: tool.function.description || '',
          parameters: this.#cleanParametersForGemini(tool.function.parameters)
        };
      }
      // Anthropic format: { name, description, input_schema }
      else if (tool.input_schema) {
        functionDef = {
          name: tool.name,
          description: tool.description || '',
          parameters: this.#cleanParametersForGemini(tool.input_schema)
        };
      }
      // Studio format: { name, description, parameters }
      else if (tool.parameters) {
        functionDef = {
          name: tool.name,
          description: tool.description || '',
          parameters: this.#cleanParametersForGemini(tool.parameters)
        };
      }

      if (functionDef) {
        functionDeclarations.push(functionDef);
      }
    }

    return [{ functionDeclarations }];
  }

  /**
   * Clean parameters to only include fields Gemini supports
   * Uses whitelist approach for standard JSON Schema fields
   */
  #cleanParametersForGemini(parameters: any): any {
    if (!parameters || typeof parameters !== 'object') {
      return parameters;
    }

    // Handle arrays
    if (Array.isArray(parameters)) {
      return parameters.map(item => this.#cleanParametersForGemini(item));
    }

    // Whitelist of JSON Schema fields that Gemini supports
    // NOTE: Gemini has strict limits on schema complexity. We only include
    // the most basic fields to avoid "too many states" errors.
    // Excluded: format, minimum, maximum, minLength, maxLength, pattern, minItems, maxItems
    // These create constraints that can exceed Gemini's serving limits.
    const allowedFields = [
      'type',
      'properties',
      'required',
      'description',
      'items',
      'enum',
      'default',
      'nullable',
      'anyOf',
      'allOf',
      'oneOf'
    ];

    const cleaned: any = {};

    for (const key of allowedFields) {
      if (key in parameters) {
        // Recursively clean nested objects (properties, items, etc.)
        if (key === 'properties' && typeof parameters[key] === 'object') {
          cleaned[key] = {};
          for (const propKey in parameters[key]) {
            const cleanedProp = this.#cleanParametersForGemini(parameters[key][propKey]);
            if (cleanedProp && typeof cleanedProp === 'object') {
              cleaned[key][propKey] = withValue(cleanedProp);
            }
          }
        } else if (key === 'items' && parameters[key] && typeof parameters[key] === 'object') {
          // Gemini takes one schema for all items: a list of them, one per position, is any of them.
          const items = Array.isArray(parameters[key]) ? { anyOf: parameters[key] } : parameters[key];
          cleaned[key] = withValue(this.#cleanParametersForGemini(items));
        } else if ((key === 'anyOf' || key === 'allOf' || key === 'oneOf') && Array.isArray(parameters[key])) {
          // JSON Schema's `true` is any value. `false` and `null` name no value and are left out, as is a union of none.
          const members = parameters[key].map((item: any) => (item === true ? {} : item)).filter((item: any) => item && typeof item === 'object');
          if (members.length > 0) cleaned[key] = members.map((item: any) => withValue(this.#cleanParametersForGemini(item)));
        } else {
          cleaned[key] = parameters[key];
        }
      }
    }

    // Filter the 'required' array to only include properties that exist in cleaned.properties
    // This prevents Gemini errors when required references non-existent properties
    if (cleaned.required && Array.isArray(cleaned.required) && cleaned.properties) {
      cleaned.required = cleaned.required.filter((propName: string) =>
        propName in cleaned.properties
      );

      // Remove required array if it's empty
      if (cleaned.required.length === 0) {
        delete cleaned.required;
      }
    }

    return cleaned;
  }

  /**
   * Extract text content from Gemini response
   */
  #extractTextContent(content: Content): string {
    if (!content.parts || content.parts.length === 0) {
      return '';
    }

    const textParts = content.parts
      .filter(part => 'text' in part && (part as any).thought !== true)
      .map(part => (part as any).text);

    return textParts.join('');
  }

  /**
   * Extract tool calls from Gemini response
   */
  #extractToolCalls(content: Content): any[] {
    if (!content.parts || content.parts.length === 0) {
      return [];
    }

    const toolCalls: any[] = [];

    for (const part of content.parts) {
      if ('functionCall' in part && part.functionCall) {
        toolCalls.push({
          id: part.functionCall.name, // Use function name as ID since Google doesn't provide IDs
          name: part.functionCall.name,
          args: structuredClone(part.functionCall.args || {})
        });
      }
    }

    return toolCalls;
  }

  /**
   * Extract provider-specific parameters from model config
   */
  #extractProviderParams(): Record<string, any> {
    const metadata = (this.primaryModelConfig as any).metadata || {};
    // Gemini caches implicitly (promptCacheCapabilities.ts): the caching metadata keys are never model config.
    const { displayName, reasoning_effort, prompt_cache_breakpoints: _off, prompt_cache_key: _key, ...providerParams } = metadata;
    const existing = providerParams.generationConfig?.thinkingConfig;
    const mapped = geminiThinkingConfig(this.model, reasoning_effort, existing);
    if (mapped) providerParams.generationConfig = { ...(providerParams.generationConfig || {}), thinkingConfig: mapped };
    return providerParams;
  }
}
