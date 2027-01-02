/**
 * GoogleExecutor with the real @google/generative-ai SDK, against a local server.
 *   - A stream that stalls, is stopped or breaks fails with its own error and leaves no rejection unhandled.
 *   - Every property and item of a tool reaches the request, one that names no type as a value of any type.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.AGNT_STREAM_IDLE_TIMEOUT_MS = '150'; });

import GoogleExecutor from '../providers/google.js';

const chunk = (text: string) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })}\r\n\r\n`;
const answers = (res: ServerResponse) => { res.end(chunk('whole')); };

let server: Server;
let requests: any[] = [];
let replies: Array<(res: ServerResponse) => void> = [];
const unhandled: unknown[] = [];
const note = (reason: unknown) => { unhandled.push(reason); };
const realFetch = globalThis.fetch;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    (replies.shift() ?? answers)(res);
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const { port } = server.address() as AddressInfo;
  // The SDK's address is fixed in the adapter: only the host is changed here.
  globalThis.fetch = ((url: any, init: any) => realFetch(String(url).replace('https://generativelanguage.googleapis.com', `http://127.0.0.1:${port}`), init)) as typeof fetch;
  process.on('unhandledRejection', note);
});
afterAll(async () => {
  process.off('unhandledRejection', note);
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((done) => { server.close(done); });
});
beforeEach(() => { requests = []; replies = []; unhandled.length = 0; });
afterEach(async () => {
  await new Promise((done) => { setTimeout(done, 50); });
  expect(unhandled).toEqual([]);
});

const executor = () => new GoogleExecutor({
  manifest: {
    $schema: 'x', kind: 'PromptManifest', apiVersion: 'v2', metadata: { name: 't', title: 't', description: '' },
    spec: { routingStrategy: 'fallback', enableToolCalls: false, variables: [], files: [], tools: [], models: [{ provider: 'google', model: 'gemini-2.5-pro' }], dependencies: [] },
  },
  credentials: { google: { apiKey: 'test' } },
  logLevel: 'silent',
} as any);
const ask = (options: any = {}) => executor().invoke([{ role: 'user', content: 'hi' }] as any, options);

describe('a Gemini stream that does not finish', () => {
  const stalls = (res: ServerResponse) => { res.write(chunk('half')); };

  it('stalled: tried again, and the next answer is the turn', async () => {
    replies = [stalls];
    expect((await ask({ idleRetries: 1 })).message.content).toBe('whole');
    expect(requests).toHaveLength(2);
  });

  it('stalled with no retry left: the stall is the error', async () => {
    replies = [stalls];
    await expect(ask({ idleRetries: 0 })).rejects.toMatchObject({ name: 'StreamAbortError', reason: 'idle' });
  });

  it('stopped by the caller: the stop is the error', async () => {
    const stop = new AbortController();
    replies = [(res) => { stalls(res); setTimeout(() => stop.abort(), 30); }];
    await expect(ask({ signal: stop.signal })).rejects.toMatchObject({ reason: 'external' });
  });

  it("broken off: the SDK's error is the error", async () => {
    replies = [(res) => { stalls(res); setTimeout(() => res.destroy(), 30); }];
    await expect(ask()).rejects.toThrow('Error reading from the stream');
  });
});

describe('the tools Gemini is sent', () => {
  it('keep every property and item, one that names no type as any value', async () => {
    const parameters = {
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri' },
        body: {},
        described: { description: 'JSON body' },
        when: { format: 'date-time' },
        people: { type: 'array', items: {} },
        choice: { enum: ['a', 'b'] },
        either: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        inner: { type: 'object', properties: { value: {} }, required: ['value'] },
      },
      required: ['url', 'body', 'missing'],
    };
    await ask({ tools: [{ type: 'function', function: { name: 'http_request', description: 'd', parameters } }] });
    const sent = requests[0].tools[0].functionDeclarations[0].parameters;
    const { anyOf } = sent.properties.body;
    expect(anyOf.map((branch: any) => branch.type)).toEqual(['string', 'number', 'boolean', 'object', 'array']);
    expect(sent).toEqual({
      type: 'object',
      properties: {
        url: { type: 'string' },
        body: { anyOf },
        described: { description: 'JSON body', anyOf },
        when: { anyOf },
        people: { type: 'array', items: { anyOf } },
        choice: { enum: ['a', 'b'] },
        either: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        inner: { type: 'object', properties: { value: { anyOf } }, required: ['value'] },
      },
      required: ['url', 'body'],
    });
  });
});
