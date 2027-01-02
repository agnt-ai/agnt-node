/**
 * An answer whose provider reported no token counts: its usage is unknown, never zero. The adapter leaves `usage` out,
 * and the run adds nothing for the turn, counts it in `unmeasuredTurns`, marks its trace and logs it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { openAIStreamFromCompletion, openAIResponsesStreamFromResponse, googleStreamResult } from './_streamMocks.js';

const chatCreate = vi.fn();
const responsesCreate = vi.fn();
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(function () { return { chat: { completions: { create: chatCreate } }, responses: { create: responsesCreate } }; }),
}));
const googleStream = vi.fn();
vi.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () { return { getGenerativeModel: () => ({ generateContentStream: googleStream }) }; }),
}));
const bedrockSend = vi.fn();
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn().mockImplementation(function () { return { send: bedrockSend }; }),
  ConverseCommand: vi.fn().mockImplementation(function (params: any) { return { params }; }),
}));

import OpenAIExecutor from '../providers/openai.js';
import AzureFoundryExecutor from '../providers/azureFoundry.js';
import OpenAICompatibleExecutor from '../providers/openaiCompatible.js';
import GoogleExecutor from '../providers/google.js';
import BedrockExecutor from '../providers/bedrock.js';
import { HookRegistry } from '../hooks.js';

const AZURE = { azureFoundry: { apiKey: 'k', endpoint: 'https://res.services.ai.azure.com/openai/v1' } };
const chat = (usage: any) => chatCreate.mockImplementation(async () => openAIStreamFromCompletion({ choices: [{ message: { role: 'assistant', content: 'hi' } }], usage }));
const responses = (usage: any) => responsesCreate.mockImplementation(async () => openAIResponsesStreamFromResponse({
  status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] }], usage,
}));
const gemini = (usageMetadata: any) => googleStream.mockImplementation(async () => googleStreamResult({ candidates: [{ content: { parts: [{ text: 'hi' }] } }], usageMetadata }));
const bedrock = (usage: any) => bedrockSend.mockImplementation(async () => ({ output: { message: { role: 'assistant', content: [{ text: 'hi' }] } }, stopReason: 'end_turn', usage }));

// [name, executor class, provider, model, credentials, sets the answer's usage, its names for the input and output counts]
const ADAPTERS: Array<[string, any, string, string, any, (usage: any) => void, string, string]> = [
  ['OpenAI chat', OpenAIExecutor, 'openai', 'gpt-4o', { openai: { apiKey: 'k' } }, chat, 'prompt_tokens', 'completion_tokens'],
  ['OpenAI Responses', OpenAIExecutor, 'openai', 'gpt-5.5', { openai: { apiKey: 'k' } }, responses, 'input_tokens', 'output_tokens'],
  ['Azure chat', AzureFoundryExecutor, 'azureFoundry', 'DeepSeek-V3', AZURE, chat, 'prompt_tokens', 'completion_tokens'],
  ['Azure Responses', AzureFoundryExecutor, 'azureFoundry', 'gpt-5.6-luna', AZURE, responses, 'input_tokens', 'output_tokens'],
  ['OpenAI-compatible', OpenAICompatibleExecutor, 'together', 'moonshotai/Kimi-K2', { together: { apiKey: 'k' } }, chat, 'prompt_tokens', 'completion_tokens'],
  ['Gemini', GoogleExecutor, 'google', 'gemini-2.5-flash', { google: { apiKey: 'k' } }, gemini, 'promptTokenCount', 'candidatesTokenCount'],
  ['Bedrock', BedrockExecutor, 'bedrock', 'vendor.model-v1:0', { bedrock: { region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 's' } }, bedrock, 'inputTokens', 'outputTokens'],
];

const make = (Executor: any, provider: string, model: string, credentials: any, extra: any = {}) => new Executor({
  manifest: {
    kind: 'PromptManifest', apiVersion: 'v2', metadata: { name: 't', title: 'T', description: '' },
    spec: { routingStrategy: 'fallback', enableToolCalls: false, variables: [], files: [], tools: [], models: [{ provider, model }], dependencies: [] },
  },
  credentials, logLevel: 'silent', ...extra,
});

beforeEach(() => { vi.clearAllMocks(); });

describe.each(ADAPTERS)('%s', (_name, Executor, provider, model, credentials, answers, input, output) => {
  const turn = async (usage: any) => {
    answers(usage);
    const res = await make(Executor, provider, model, credentials).invoke([{ role: 'user', content: 'q' }], {});
    expect(res.message.content).toBe('hi');
    return res;
  };

  it.each([
    ['no usage', undefined], ['a null usage', null], ['an empty usage', {}], ['null counts', { [input]: null, [output]: null }],
  ])('%s: the answer comes back without usage', async (_what, usage) => {
    expect('usage' in (await turn(usage))).toBe(false);
  });

  it('counts that are zero were reported, and stay', async () => {
    expect((await turn({ [input]: 0, [output]: 0 })).usage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });

  it('one count alone is a report: an API may leave out a zero', async () => {
    expect((await turn({ [input]: 9 })).usage).toMatchObject({ input_tokens: 9, output_tokens: 0 });
  });

  it('a run adds nothing for the turn, and says so on its usage, its trace and in the log', async () => {
    const payloads: any[] = [];
    const hooks = new HookRegistry();
    hooks.register('llm_output', async (payload: any) => { payloads.push(payload); });
    const run = async (usage: any) => {
      answers(usage);
      const lines: string[] = [];
      const ex = make(Executor, provider, model, credentials, { hooks, log: (line: string) => lines.push(line), logLevel: 'info', messages: [{ role: 'user', content: 'q' }] });
      const result = await ex.execute();
      expect(result.ok).toBe(true);
      return { usage: result.usage, payload: payloads.pop(), lines: lines.filter((line) => line.includes('no token usage')) };
    };

    const unknown = await run(undefined);
    expect(unknown.usage).toMatchObject({ inputTokens: 0, outputTokens: 0, totalCostUSD: 0, unmeasuredTurns: 1 });
    expect(unknown.payload).toMatchObject({ usageUnknown: true, cost: 0 });
    expect(unknown.lines).toHaveLength(1);
    expect(unknown.lines[0]).toContain(`${provider}/${model}`);

    const known = await run({ [input]: 9, [output]: 4 });
    expect(known.usage).toMatchObject({ inputTokens: 9, outputTokens: 4 });
    expect('unmeasuredTurns' in known.usage).toBe(false);
    expect('usageUnknown' in known.payload).toBe(false);
    expect(known.lines).toEqual([]);
  });
});

describe('a run of several turns', () => {
  it('adds up the measured turns and counts the others', async () => {
    const usages = [{ prompt_tokens: 9, completion_tokens: 4 }, undefined, { prompt_tokens: 20, completion_tokens: 6 }];
    let n = 0;
    chatCreate.mockImplementation(async () => {
      const i = n++;
      const name = i < 2 ? 'look' : 'finish_agent_run';
      return openAIStreamFromCompletion({
        choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
        usage: usages[i],
      });
    });
    const tool = (name: string) => ({ name, description: 'd', parameters: { type: 'object', properties: {} } });
    const ex = new OpenAIExecutor({
      manifest: {
        kind: 'PromptManifest', apiVersion: 'v2', metadata: { name: 't', title: 'T', description: '' },
        spec: { routingStrategy: 'fallback', enableToolCalls: true, variables: [], files: [], tools: [tool('look'), tool('finish_agent_run')], models: [{ provider: 'openai', model: 'gpt-4o' }], dependencies: [] },
      },
      credentials: { openai: { apiKey: 'k' } }, logLevel: 'silent', messages: [{ role: 'user', content: 'q' }],
      toolRouter: { look: { execute: async () => ({ ok: true }) }, finish_agent_run: { execute: async () => ({ completed: true }) } },
      modelPricing: { inputTokensPer1M: 1, outputTokensPer1M: 10 },
    } as any);
    const { ok, error, usage } = await ex.execute() as any;
    expect(error).toBeUndefined();
    expect(ok).toBe(true);
    expect(usage).toMatchObject({ inputTokens: 29, outputTokens: 10, unmeasuredTurns: 1 });
    expect(usage.totalCostUSD).toBeCloseTo((29 * 1 + 10 * 10) / 1e6, 12);
  });
});
