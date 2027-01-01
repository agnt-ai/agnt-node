/**
 * A chat-completions stream our guard aborts must fail as a typed StreamAbortError, never return its partial text or
 * tool call as a finished turn.
 *
 * Runs the REAL openai SDK against a local HTTP server: the SDK ends its iterator quietly on an abort, which a mocked
 * stream that throws AbortError (stallHopsToBackup.test.ts) cannot show. Thresholds are shrunk through the env
 * overrides streaming.ts reads at import.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.AGNT_STREAM_IDLE_TIMEOUT_MS = '250';
  process.env.AGNT_STREAM_BACKSTOP_MS = '800';
});

import AzureFoundryExecutor from '../providers/azureFoundry.js';
import OpenAIExecutor from '../providers/openai.js';
import OpenAICompatibleExecutor from '../providers/openaiCompatible.js';
import { StreamAbortError } from '../providers/streaming.js';

type Script = (res: ServerResponse) => void;

let server: Server;
let base: string;
let scripts: Record<string, Script> = {};
let requests: string[] = [];

const send = (res: ServerResponse, chunk: any) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
const delta = (d: any, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });
const toolDelta = (fn: any, extra: any = {}) => delta({ tool_calls: [{ index: 0, ...extra, function: fn }] });
const done = (res: ServerResponse) => { res.write('data: [DONE]\n\n'); res.end(); };

const answer: Script = (res) => {
  send(res, delta({ role: 'assistant', content: 'whole ' }));
  send(res, delta({ content: 'answer' }));
  send(res, delta({}, 'stop'));
  send(res, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } });
  done(res);
};
/** One piece of text, then silence on an open connection. */
const stallsMidAnswer: Script = (res) => { send(res, delta({ role: 'assistant', content: 'Half an ans' })); };
/** A tool call whose arguments stop half-way, then silence. */
const stallsMidToolCall: Script = (res) => {
  send(res, toolDelta({ name: 'send_email', arguments: '' }, { id: 'call_1', type: 'function' }));
  send(res, toolDelta({ arguments: '{"to":"sam@exa' }));
};
/** A piece every 20 ms, forever: never idle. */
const dribbles: Script = (res) => {
  const t = setInterval(() => send(res, delta({ content: '.' })), 20);
  res.on('close', () => clearInterval(t));
};
/** Everything up to the finish_reason, then silence where usage and [DONE] belong. */
const stallsAfterFinish: Script = (res) => {
  send(res, delta({ role: 'assistant', content: 'whole answer' }));
  send(res, delta({}, 'stop'));
};
/** A host that ends its stream cleanly without ever sending a finish_reason. */
const endsWithoutFinishReason: Script = (res) => { send(res, delta({ role: 'assistant', content: 'whole answer' })); done(res); };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { model } = JSON.parse(body);
      requests.push(model);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      scripts[model](res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
beforeEach(() => { requests = []; scripts = {}; });

const config = (provider: string, models: string[], credentials: any, extra: any = {}) => ({
  manifest: {
    kind: 'PromptManifest', apiVersion: 'v2', metadata: { name: 'test', title: 'Test', description: '' },
    spec: { routingStrategy: 'fallback', models: models.map((model, i) => ({ provider, model, fallbackOrder: i })), files: [], tools: [], variables: [], dependencies: [] },
  },
  credentials, logLevel: 'silent', ...extra,
}) as any;

const adapters: Record<string, (models: string[], extra?: any) => any> = {
  OpenAI: (models, extra) => {
    const ex = new OpenAIExecutor(config('openai', models, { openai: { apiKey: 'k' } }, extra)) as any;
    ex.client.baseURL = `${base}/v1`; // this adapter takes no baseURL
    return ex;
  },
  'OpenAI-compatible': (models, extra) =>
    new OpenAICompatibleExecutor(config('moonshot', models, { moonshot: { apiKey: 'k', baseURL: `${base}/v1` } }, extra)),
  'Azure Foundry': (models, extra) =>
    new AzureFoundryExecutor(config('azureFoundry', models, { azureFoundry: { apiKey: 'k', endpoint: base } }, extra)),
};

const hi = [{ role: 'user', content: 'hi' }] as any;
const caught = (p: Promise<any>) => p.then((v) => { throw new Error(`returned instead of throwing: ${JSON.stringify(v)}`); }, (e) => e);

describe.each(Object.entries(adapters))('%s: a stream the guard aborts', (_name, make) => {
  it('idle mid-answer: throws the typed idle error after the in-place retries', async () => {
    scripts = { m: stallsMidAnswer };
    const err = await caught(make(['m']).invoke(hi));
    expect(err).toBeInstanceOf(StreamAbortError);
    expect(err.reason).toBe('idle');
    expect(err.cause.message).toMatch(/before a finish_reason/);
    expect(requests).toEqual(['m', 'm', 'm']);
  });

  it('idle mid-answer: a retry that completes returns only its own text', async () => {
    let n = 0;
    scripts = { m: (res) => (n++ ? answer : stallsMidAnswer)(res) };
    const out = await make(['m']).invoke(hi);
    expect(out.message.content).toBe('whole answer');
    expect(out.usage.output_tokens).toBe(2);
    expect(requests).toEqual(['m', 'm']);
  });

  it('idle mid-answer: the turn moves to the next model at the first stall', async () => {
    scripts = { m: stallsMidAnswer, backup: answer };
    const out = await make(['m', 'backup']).invokeWithFallback(hi, {});
    expect(out.message.content).toBe('whole answer');
    expect(out.fallbackTrail).toMatchObject([{ model: 'm', kind: 'timeout' }]);
    expect(requests).toEqual(['m', 'backup']);
  });

  it('tool-call arguments cut off half-way never come back as a call with {} arguments', async () => {
    scripts = { m: stallsMidToolCall };
    const err = await caught(make(['m']).invoke(hi, { idleRetries: 0 }));
    expect(err).toBeInstanceOf(StreamAbortError);
    expect(err.reason).toBe('idle');
  });

  it('backstop: terminal, one request', async () => {
    scripts = { m: dribbles };
    const err = await caught(make(['m']).invoke(hi));
    expect(err).toBeInstanceOf(StreamAbortError);
    expect(err.reason).toBe('backstop');
    expect(requests).toEqual(['m']);
  });

  it('caller deadline: terminal, one request', async () => {
    scripts = { m: dribbles };
    const err = await caught(make(['m']).invoke(hi, { deadlineAt: Date.now() + 200 }));
    expect(err).toBeInstanceOf(StreamAbortError);
    expect(err.reason).toBe('deadline');
    expect(requests).toEqual(['m']);
  });

  it('external stop: terminal, no retry and no fallback model', async () => {
    const stop = new AbortController();
    scripts = { m: (res) => { dribbles(res); setTimeout(() => stop.abort(), 80); }, backup: answer };
    const err = await caught(make(['m', 'backup']).invokeWithFallback(hi, { signal: stop.signal }));
    expect(err).toBeInstanceOf(StreamAbortError);
    expect(err.reason).toBe('external');
    expect(requests).toEqual(['m']);
  });

  it('cancel() mid-answer ends execute() as aborted, with no partial turn in the conversation', async () => {
    const ex = make(['m'], { messages: [...hi] });
    scripts = { m: (res) => { dribbles(res); setTimeout(() => ex.cancel(), 80); } };
    const out = await ex.execute();
    expect(out).toMatchObject({ ok: false, result: null, failure: { kind: 'aborted', retryable: false } });
    expect(out.messages).toEqual(hi);
  });

  it('a complete answer is returned as is', async () => {
    scripts = { m: answer };
    const out = await make(['m']).invoke(hi);
    expect(out.message.content).toBe('whole answer');
    expect(out.stopReason).toBe('stop');
    expect(requests).toEqual(['m']);
  });

  it('a guard that fires after the finish_reason keeps the complete answer', async () => {
    scripts = { m: stallsAfterFinish };
    const out = await make(['m']).invoke(hi);
    expect(out.message.content).toBe('whole answer');
    expect(out.stopReason).toBe('stop');
    expect(requests).toEqual(['m']);
  });

  it('a clean end with no finish_reason and no abort is still accepted', async () => {
    scripts = { m: endsWithoutFinishReason };
    const out = await make(['m']).invoke(hi);
    expect(out.message.content).toBe('whole answer');
    expect(out).not.toHaveProperty('stopReason');
    expect(requests).toEqual(['m']);
  });
});
