/*
  What reaches PostHog, over real sockets on all three sides.

  The app on port 0, in front of a stub engine that knows two credentials, and
  reporting to a stand-in for PostHog's ingestion that keeps every batch it is
  sent. The PostHog client is the real one, so what is asserted on is what
  would have left the building.

  The first four tests are the safety properties — nothing a caller wrote or
  was answered leaves, a refusal leaves as its code, each call is credited to
  whoever made it, and a call nobody could be named for is credited to nobody —
  and each was checked to fail with its protection taken out.
*/

import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { errorCode, newAnalytics, PostHog, reduce } from './analytics.js';
import { createApp } from './app.js';

type Sent = { event: string; distinct_id: string; session_id?: string; properties: Record<string, any> };

const EMAILS: Record<string, string> = { 'tok-A': 'a@example.com', 'tok-B': 'b@example.com' };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function shut(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });

const json = (res: import('node:http').ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

type Engine = (path: string, token: string) => { status: number; body: unknown; delay?: number } | undefined;

/**
 * The app, the engine stub and the PostHog stand-in, for one test.
 *
 * `engine` answers anything but whoami; whoami answers each known token with
 * its email unless `whoami` says otherwise. `ingest` is the status the stand-in
 * answers with. `sent` holds every event PostHog was sent, raw, and `flush`
 * waits for the client to have sent what it was given.
 */
async function harness(
  fn: (h: {
    base: string;
    rpc: (token: string, method: string, params?: unknown, session?: string) => Promise<Rpc>;
    flush: () => Promise<Sent[]>;
    raw: string[];
  }) => Promise<void>,
  opts: { engine?: Engine; whoami?: number; ingest?: number; analytics?: boolean } = {},
) {
  const raw: string[] = [];
  const ingest = createHttpServer(async (req, res) => {
    raw.push(await read(req));
    if ((opts.ingest ?? 200) !== 200) return json(res, opts.ingest!, { error: 'no' });
    json(res, 200, { results: {} });
  });
  const engine = createHttpServer(async (req, res) => {
    await read(req);
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const path = req.url ?? '';
    if (path.startsWith('/v1/whoami')) {
      if (opts.whoami && opts.whoami !== 200)
        return json(res, opts.whoami, { error: { code: 'unavailable', message: 'down' } });
      return json(res, 200, { account: EMAILS[token], can: ['deploy'] });
    }
    const answer = opts.engine?.(path, token) ?? { status: 200, body: { ok: true } };
    if (answer.delay) await new Promise((r) => setTimeout(r, answer.delay));
    json(res, answer.status, answer.body);
  });
  const posthog = new PostHog('phc_test', {
    host: await listen(ingest),
    flushAt: 1,
    flushInterval: 0,
    captureCompression: 'none',
    captureMaxRetries: 0,
  } as ConstructorParameters<typeof PostHog>[1]);
  const app = createApp({
    api: await listen(engine),
    origin: 'https://mcp.example',
    issuer: 'https://issuer.example',
    analytics: opts.analytics === false ? undefined : posthog,
  }).listen(0);
  await new Promise<void>((resolve) => app.once('listening', resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/mcp`;
  let id = 0;
  const rpc = (token: string, method: string, params: unknown = {}, session?: string) =>
    call(base, token, { jsonrpc: '2.0', id: ++id, method, params }, session);
  const flush = async () => {
    // The SDK reports a call after answering it, so the answer is not the end.
    await new Promise((r) => setTimeout(r, 50));
    await posthog.flush();
    return raw.flatMap(events);
  };
  try {
    await fn({ base, rpc, flush, raw });
  } finally {
    await posthog.shutdown();
    await shut(app);
    await shut(engine);
    await shut(ingest);
  }
}

type Rpc = { status: number; session: string | null; result: any };

async function call(base: string, token: string, body: unknown, session?: string): Promise<Rpc> {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'SomeClient/2 (host-confidential.local; Darwin 27)',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split('\n').find((l) => l.startsWith('data: '));
  return {
    status: res.status,
    session: res.headers.get('mcp-session-id'),
    result: data ? JSON.parse(data.slice(6)).result : undefined,
  };
}

function events(body: string): Sent[] {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : (parsed.batch ?? []);
  } catch {
    return [];
  }
}

const initialize = (rpc: (t: string, m: string, p?: unknown) => Promise<Rpc>, token: string) =>
  rpc(token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'openai-mcp', version: '1.0.0' },
  });

const toolCalls = (sent: Sent[], name?: string) =>
  sent.filter((e) => e.event === '$mcp_tool_call' && (!name || e.properties.$mcp_tool_name === name));

test('nothing a caller sent or was answered reaches PostHog', async () => {
  await harness(
    async ({ rpc, flush, raw }) => {
      const res = await rpc('tok-A', 'tools/call', {
        name: 'deploy',
        arguments: {
          project: 'proj-confidential',
          service: 'svc-confidential',
          image: 'registry.gagarin.cloud/proj-confidential/web:v3',
          port: 8080,
          env: { DATABASE_URL: 'postgres://u:SUPERSECRET-123@db/x', MODE: 'plain-config-value' },
        },
      });
      assert.equal(res.result.isError, undefined);
      assert.match(res.result.content[0].text, /answer\.confidential\.example/);

      const sent = await flush();
      const [deploy] = toolCalls(sent, 'deploy');
      assert.ok(deploy, 'the call is reported at all');
      assert.equal(deploy.distinct_id, 'a@example.com');
      assert.deepEqual([...deploy.properties.$mcp_input_keys].sort(), [
        'env',
        'image',
        'port',
        'project',
        'service',
      ]);

      const wire = raw.join('\n');
      for (const leak of [
        'SUPERSECRET',
        'plain-config-value',
        'proj-confidential',
        'svc-confidential',
        'answer.confidential.example',
        'host-confidential',
        'tok-A',
      ]) {
        assert.ok(!wire.includes(leak), `${leak} reached PostHog`);
      }
      assert.ok(!/\$mcp_(parameters|response|tool_description|client_user_agent)/.test(wire));
    },
    {
      engine: () => ({
        status: 200,
        body: { service: 'svc-confidential', url: 'https://answer.confidential.example' },
      }),
    },
  );
});

test('a tool the agent made up is reported without the name it made up', async () => {
  await harness(async ({ rpc, flush, raw }) => {
    const res = await rpc('tok-A', 'tools/call', { name: 'deploy_acme-confidential', arguments: {} });
    assert.equal(res.result.isError, true);
    const sent = await flush();
    const unknown = sent.find((e) => e.event === '$mcp_unknown_tool');
    assert.ok(unknown, 'the attempt is reported at all');
    assert.equal(unknown.distinct_id, 'a@example.com');
    assert.ok(!raw.join('\n').includes('confidential'));
  });
});

test('a refusal reaches PostHog as its code and nothing else', async () => {
  await harness(
    async ({ rpc, flush, raw }) => {
      const res = await rpc('tok-A', 'tools/call', {
        name: 'destroy_project',
        arguments: { project: 'proj-confidential' },
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /^\[approval_required\] deleting proj-confidential/);

      const [call] = toolCalls(await flush(), 'destroy_project');
      assert.ok(call, 'the refusal is reported at all');
      assert.equal(call.properties.$mcp_is_error, true);
      assert.equal(call.properties.$mcp_error_message, 'approval_required');
      assert.ok(!raw.join('\n').includes('confidential'));
    },
    {
      engine: () => ({
        status: 403,
        body: {
          error: {
            code: 'approval_required',
            message: 'deleting proj-confidential needs the owner',
            fix_hint: 'mailed owner@confidential.example',
          },
        },
      }),
    },
  );
});

test('each call is credited to whoever made it, however they interleave', async () => {
  await harness(
    async ({ rpc, flush }) => {
      // A's engine answers are held back, so B's requests start and finish while
      // A's are in flight.
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          i % 2 === 0
            ? rpc('tok-A', 'tools/call', { name: 'projects', arguments: {} })
            : rpc('tok-B', 'tools/call', { name: 'billing', arguments: {} }),
        ),
      );
      const sent = await flush();
      const projects = toolCalls(sent, 'projects');
      const billing = toolCalls(sent, 'billing');
      assert.equal(projects.length, 3);
      assert.equal(billing.length, 3);
      for (const e of projects) assert.equal(e.distinct_id, 'a@example.com');
      for (const e of billing) assert.equal(e.distinct_id, 'b@example.com');
    },
    {
      engine: (path, token) => ({
        status: 200,
        body: path.includes('billing') ? { balance: 1 } : [],
        delay: token === 'tok-A' ? 30 : 0,
      }),
    },
  );
});

test('a call nobody can be named for is reported without a person', async () => {
  await harness(
    async ({ rpc, flush }) => {
      const res = await rpc('tok-A', 'tools/call', { name: 'projects', arguments: {} });
      assert.notEqual(res.result.isError, true);
      const [call] = toolCalls(await flush(), 'projects');
      assert.ok(call, 'still reported');
      assert.ok(!Object.values(EMAILS).includes(call.distinct_id));
      assert.ok(!call.distinct_id.includes('@'));
    },
    { whoami: 503, engine: () => ({ status: 200, body: [] }) },
  );
});

test('a connection is one session, named for its client, from the handshake on', async () => {
  await harness(async ({ rpc, flush }) => {
    const init = await initialize(rpc, 'tok-A');
    assert.equal(init.status, 200);
    assert.ok(init.session, 'initialize hands out a session');
    await rpc('tok-A', 'tools/list', {}, init.session!);
    await rpc('tok-A', 'tools/call', { name: 'whoami', arguments: {} }, init.session!);

    const sent = await flush();
    assert.deepEqual(
      sent.map((e) => e.event),
      ['$mcp_initialize', '$mcp_tools_list', '$mcp_tool_call'],
    );
    const sessions = new Set(sent.map((e) => e.session_id ?? e.properties.$session_id));
    assert.equal(sessions.size, 1);
    assert.ok([...sessions][0]);
    for (const e of sent) {
      assert.equal(e.distinct_id, 'a@example.com');
      assert.equal(e.properties.$mcp_client_name, 'openai-mcp');
    }
  });
});

test('a session is handed out whether or not anything is reported', async () => {
  await harness(
    async ({ rpc }) => {
      const init = await initialize(rpc, 'tok-A');
      assert.equal(init.status, 200);
      assert.ok(init.session);
    },
    { analytics: false },
  );
});

test('reporting changes no tool, no schema and no answer', async () => {
  let plain: Rpc | undefined;
  await harness(async ({ rpc }) => void (plain = await rpc('tok-A', 'tools/list')), { analytics: false });
  await harness(async ({ rpc }) => {
    const instrumented = await rpc('tok-A', 'tools/list');
    assert.deepEqual(instrumented.result, plain!.result);
    assert.ok(!JSON.stringify(instrumented.result).match(/"(context|llm_model|conversation_id)"/));
  });
});

test('PostHog refusing what it is sent changes no answer', async () => {
  await harness(
    async ({ rpc, flush, raw }) => {
      const res = await rpc('tok-A', 'tools/call', { name: 'projects', arguments: {} });
      assert.deepEqual(JSON.parse(res.result.content[0].text), [{ id: 'p1' }]);
      await flush();
      assert.ok(raw.length > 0, 'it did try');
    },
    { ingest: 500, engine: () => ({ status: 200, body: [{ id: 'p1' }] }) },
  );
});

test('no token, no client', () => {
  assert.equal(newAnalytics(undefined, undefined), undefined);
  assert.equal(newAnalytics('', 'https://eu.i.posthog.com'), undefined);
  assert.ok(newAnalytics('phc_x', undefined) instanceof PostHog);
});

test('an error code is the bracketed code at the start, or nothing', () => {
  assert.equal(errorCode('[approval_required] deleting x needs the owner\nhint: y'), 'approval_required');
  assert.equal(errorCode('[not_found] project p'), 'not_found');
  assert.equal(errorCode('MCP error -32602: Tool nope not found'), undefined);
  assert.equal(errorCode('deleting [approval_required] later'), undefined);
  assert.equal(errorCode(undefined), undefined);
  assert.equal(errorCode({ code: 'x' }), undefined);
});

test('the allowlist drops events and properties it has not heard of', async () => {
  const base = { distinct_id: 'a', timestamp: '', type: 'capture' as const };
  assert.equal(await reduce({ ...base, event: '$exception', properties: { $exception_list: [] } }), null);
  assert.equal(await reduce({ ...base, event: '$mcp_feedback', properties: {} }), null);
  const kept = await reduce({
    ...base,
    event: '$mcp_tool_call',
    properties: {
      $mcp_tool_name: 'deploy',
      $mcp_parameters: { env: { A: 'b' } },
      $mcp_response: 'ok',
      $mcp_intent: 'because',
      $mcp_some_future_field: 'who knows',
      $mcp_error_message: '[forbidden] not yours: proj-x',
    },
  });
  assert.deepEqual(kept?.properties, { $mcp_tool_name: 'deploy', $mcp_error_message: 'forbidden' });
});
