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
  // The SDK's address is fixed in the adapter: its requests go to the local server, and any other host is refused.
  globalThis.fetch = (async (url: any, init: any) => {
    const { origin, pathname, search } = new URL(String(url));
    if (origin !== 'https://generativelanguage.googleapis.com') throw new Error(`unexpected host ${origin}`);
    return realFetch(`http://127.0.0.1:${port}${pathname}${search}`, init);
  }) as typeof fetch;
  await expect(fetch('https://example.com/')).rejects.toThrow('unexpected host');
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

describe('a Gemini stream that finishes', () => {
  it('gives the text and the usage', async () => {
    expect(await ask()).toMatchObject({ message: { content: 'whole' }, usage: { input_tokens: 1, output_tokens: 1 } });
  });

  it('an error only in the combined response is the error', async () => {
    replies = [(res) => { res.end('data: {"candidates":[null]}\r\n\r\n'); }];
    await expect(ask()).rejects.toThrow('citationMetadata');
  });
});

describe('the tools Gemini is sent', () => {
  const scalars = [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'object' }];
  const any = {
    anyOf: [...scalars, {
      type: 'array',
      items: { anyOf: [...scalars, { type: 'array', items: { anyOf: scalars, nullable: true } }], nullable: true },
    }],
    nullable: true,
  };
  const sent = async (properties: any, required: string[] = []) => {
    await ask({ tools: [{ type: 'function', function: { name: 'lookup', description: 'd', parameters: { type: 'object', properties, required } } }] });
    return requests[0].tools[0].functionDeclarations[0].parameters;
  };

  it('keep every property and item, one that names no type as any value', async () => {
    expect(await sent({
      url: { type: 'string', format: 'uri' },
      body: {},
      described: { description: 'JSON body' },
      when: { format: 'date-time' },
      people: { type: 'array', items: {} },
      cells: { type: 'array', items: { description: 'text, number, true/false or null' } },
      choice: { enum: ['a', 'b'] },
      inner: { type: 'object', properties: { value: {} }, required: ['value'] },
    }, ['url', 'body', 'missing'])).toEqual({
      type: 'object',
      properties: {
        url: { type: 'string' },
        body: any,
        described: { description: 'JSON body', ...any },
        when: any,
        people: { type: 'array', items: any },
        cells: { type: 'array', items: { description: 'text, number, true/false or null', ...any } },
        choice: { enum: ['a', 'b'] },
        inner: { type: 'object', properties: { value: any }, required: ['value'] },
      },
      required: ['url', 'body'],
    });
  });

  it('say a value for every member of a union and every position of a list', async () => {
    const text = { type: 'string' };
    expect((await sent({
      reference: { anyOf: [{ $ref: '#/$defs/Person' }, text] },
      empty: { oneOf: [{}, text] },
      either: { oneOf: [{ required: ['a'] }, { required: ['b'] }] },
      pair: { type: 'array', items: [text, {}] },
    })).properties).toEqual({
      reference: { anyOf: [any, text] },
      empty: { oneOf: [any, text] },
      either: { oneOf: [{ required: ['a'] }, { required: ['b'] }] },
      pair: { type: 'array', items: { anyOf: [text, any] } },
    });
  });

  it.each([
    ['true in a union is any value', { anyOf: [true, { type: 'string' }] }, { anyOf: [any, { type: 'string' }] }],
    ['false in a union is left out', { anyOf: [false, { type: 'string' }] }, { anyOf: [{ type: 'string' }] }],
    ['null in a union is left out', { oneOf: [null, { type: 'string' }] }, { oneOf: [{ type: 'string' }] }],
    ['a union of none is left out', { type: 'string', anyOf: [false, null] }, { type: 'string' }],
    ['a list of items takes the same', { type: 'array', items: [true, false, null, { type: 'string' }] }, { type: 'array', items: { anyOf: [any, { type: 'string' }] } }],
    ['an empty list of items is any value', { type: 'array', items: [] }, { type: 'array', items: any }],
  ])('%s', async (_, given, expected) => {
    expect((await sent({ value: given })).properties.value).toEqual(expected);
  });
});
