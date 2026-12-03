/*
  The tools, through a real MCP client.

  Every one of them is a path, a method and a body, and the only way to be wrong
  about that is to be wrong quietly — a deploy that PUTs to the wrong path
  answers 404 and reads like a missing service. So these tests speak the protocol
  properly, over an in-memory transport, and assert on the request that would
  have gone to the engine.
*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { Api } from './api.js';
import { createServer } from './server.js';
import { APPROVAL_REQUIRED, DESTRUCTIVE_WITHOUT_APPROVAL, OPEN_WORLD, READS_THAT_WRITE } from './tools.js';
import { TOOLS_SNAPSHOT, type SnapshotRow } from './tools.snapshot.js';

type Seen = { url: string; method: string; body: unknown; headers: Record<string, string> };

/** A client wired to a server whose engine is a function. */
async function connected(reply: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Seen = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : undefined,
      headers,
    };
    seen.push(call);
    return reply(call);
  }) as typeof fetch;

  const server = createServer(new Api('https://api.example', 'a-credential'));
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    client,
    seen,
    async [Symbol.asyncDispose]() {
      globalThis.fetch = real;
      await client.close();
      await server.close();
    },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const textOf = (result: any) => result.content.map((c: any) => c.text).join('\n');

test('every tool is described, and the ones that cannot be here are not', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const names = tools.map((t) => t.name);

    // The spine of the product: if one of these ever disappears, an agent loses
    // a verb it was told it has.
    for (const expected of ['whoami', 'projects', 'status', 'deploy', 'logs', 'add_resource']) {
      assert.ok(names.includes(expected), `${expected} is missing`);
    }
    // And the ones that need a docker daemon and a working copy. A tool named
    // `ship` here would fail at pull time with an error that reads like a
    // registry fault; see the header of tools.ts.
    for (const absent of ['ship', 'build', 'push', 'connect']) {
      assert.ok(!names.includes(absent), `${absent} cannot work over MCP and must not be offered`);
    }
    for (const tool of tools) {
      assert.ok((tool.description ?? '').length > 40, `${tool.name} needs a real description`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// whoami is the first call of every session, so whatever it returns reaches
// every conversation. The engine's answer names the account by email, which no
// task here needs; it must not get through.
test("a read carries the credential, and whoami never the caller's email", async () => {
  const kit = await connected(() =>
    json({ account: 'someone@example.com', can: ['deploy'], registry: 'registry.example' }),
  );
  try {
    const result = await kit.client.callTool({ name: 'whoami', arguments: {} });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/whoami');
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(kit.seen[0]?.headers.Authorization, 'Bearer a-credential');
    assert.match(textOf(result), /registry\.example/);
    assert.doesNotMatch(textOf(result), /@/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('deploy PUTs the service and passes the environment through whole', async () => {
  const kit = await connected(() => json({ name: 'web' }));
  try {
    await kit.client.callTool({
      name: 'deploy',
      arguments: {
        project: 'shop',
        service: 'web',
        image: 'registry.gagarin.cloud/abc123/web:v3',
        port: 8080,
        env: { DATABASE_URL: 'postgres://…' },
      },
    });
    const call = kit.seen[0]!;
    assert.equal(call.url, 'https://api.example/v1/projects/shop/services/web');
    assert.equal(call.method, 'PUT');
    // project and service name the path; they are not fields in the body.
    assert.deepEqual(call.body, {
      image: 'registry.gagarin.cloud/abc123/web:v3',
      port: 8080,
      env: { DATABASE_URL: 'postgres://…' },
    });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('deploy sends min_replicas and max_replicas when given, and neither when absent', async () => {
  const kit = await connected(() => json({ name: 'web' }));
  try {
    const base = {
      project: 'shop',
      service: 'web',
      image: 'registry.gagarin.cloud/abc123/web:v3',
      port: 8080,
    };
    await kit.client.callTool({ name: 'deploy', arguments: { ...base, min_replicas: 2, max_replicas: 4 } });
    await kit.client.callTool({ name: 'deploy', arguments: base });
    assert.equal((kit.seen[0]!.body as any).min_replicas, 2);
    assert.equal((kit.seen[0]!.body as any).max_replicas, 4);
    assert.ok(!('min_replicas' in (kit.seen[1]!.body as object)));
    assert.ok(!('max_replicas' in (kit.seen[1]!.body as object)));
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a minted rotation still sends an empty body', async () => {
  const kit = await connected(() => json({ resource: 'db' }));
  try {
    await kit.client.callTool({ name: 'rotate_resource', arguments: { project: 'shop', resource: 'db' } });
    assert.deepEqual(kit.seen[0]!.body, {});
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// An external's values are a third party's secrets, and no tool here takes
// one: changing them is `gg resource rotate --env-file`. A client that still
// sends them is refused by name, and nothing reaches the engine.
test('rotate_resource takes no values, and a client that sends some is refused', async () => {
  const kit = await connected(() => json({}));
  try {
    for (const values of [
      { env: { API_KEY: 'sk-a' } },
      { set: { API_KEY: 'sk-a' } },
      { unset: ['API_KEY'] },
    ]) {
      const result = await kit.client.callTool({
        name: 'rotate_resource',
        arguments: { project: 'shop', resource: 'openai', ...values },
      });
      assert.equal(result.isError, true, `${Object.keys(values)[0]} must be refused`);
    }
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('resource_keys asks the keys endpoint and returns no values', async () => {
  const kit = await connected(() =>
    json({ resource: 'openai', type: 'external', keys: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] }),
  );
  try {
    const result = await kit.client.callTool({
      name: 'resource_keys',
      arguments: { project: 'shop', resource: 'openai' },
    });
    assert.equal(kit.seen[0]!.url, 'https://api.example/v1/projects/shop/resources/openai/keys');
    assert.equal(kit.seen[0]!.method, 'GET');
    assert.match(textOf(result), /OPENAI_API_KEY/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('the safe read is the one a model is steered to', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const keys = tools.find((t: any) => t.name === 'resource_keys')!;
    const status = tools.find((t: any) => t.name === 'status')!;
    // Names are the most any tool here says about a resource's values, and the
    // descriptions must not send a model looking for more.
    assert.match(keys.description!, /no tool here returns the values/i);
    assert.match(status.description!, /no tool here returns the values/i);
    // And status must not send anyone looking for values it no longer carries.
    assert.match(status.description!, /does not carry a resource's environment/i);
    // Nor a service's: the engine returns names only, and the descriptions must
    // say so rather than send an agent looking for values that are not there.
    const history = tools.find((t: any) => t.name === 'history')!;
    assert.match(status.description!, /no environment values, at any role/i);
    assert.match(status.description!, /env_keys/);
    assert.match(history.description!, /never the values/i);
    assert.doesNotMatch(history.description!, /port, environment and/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('an external is rolled back through the same verb a service uses', async () => {
  const kit = await connected(() =>
    json({
      revision: 3,
      restored_from: 1,
      service: { kind: 'resource:external' },
      changed: ['CFG_LOG_LEVEL'],
      dependents: ['web', 'worker'],
    }),
  );
  try {
    const result = await kit.client.callTool({
      name: 'rollback',
      arguments: { project: 'shop', service: 'cfg', to: 1 },
    });
    // One verb, one path. A resource is named where a service would be.
    assert.equal(kit.seen[0]!.url, 'https://api.example/v1/projects/shop/services/cfg/rollback');
    assert.deepEqual(kit.seen[0]!.body, { to: 1 });
    // The dependents come back, because that is the blast radius of the call.
    assert.match(textOf(result), /worker/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('the rollback tool says config is undone at the resource, not the dependent', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const rollback = tools.find((t: any) => t.name === 'rollback')!;
    const add = tools.find((t: any) => t.name === 'add_resource')!;
    // The instruction an agent needs and would otherwise get wrong: rolling
    // back a dependent does not undo a config change, because the injected half
    // is re-derived rather than restored.
    assert.match(rollback.description!, /roll back the external resource holding it/i);
    // And where an external comes from, since this server cannot make one.
    assert.match(add.description!, /gg resource add PROJECT\/NAME external --env-file/);

    // The failure mode this is really guarding: an agent asked to change one
    // variable, without the user's env file, reconstructing the whole
    // environment from history and redeploying. That silently drops whatever it
    // misread. History no longer carries the values, so the danger now is a
    // redeploy with a guess — and `deploy` has to warn against it by name and
    // point at the alternative.
    const deploy = tools.find((t: any) => t.name === 'deploy')!;
    assert.match(deploy.description!, /do NOT reconstruct it/i);
    assert.match(deploy.description!, /external/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('an address is asked for by name, and released by query', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    await kit.client.callTool({
      name: 'add_domain',
      arguments: { project: 'shop', service: 'web', domain: 'shop.example.com' },
    });
    assert.equal(kit.seen[0]?.method, 'PUT');
    assert.deepEqual(kit.seen[0]?.body, { domain: 'shop.example.com' });

    // No domain is the request for the generated address, not a mistake — the
    // engine reads an empty string that way and this must send one.
    await kit.client.callTool({
      name: 'add_domain',
      arguments: { project: 'shop', service: 'web' },
    });
    assert.deepEqual(kit.seen[1]?.body, { domain: '' });

    await kit.client.callTool({
      name: 'remove_domain',
      arguments: { project: 'shop', service: 'web', domain: 'shop.example.com' },
    });
    assert.equal(kit.seen[2]?.method, 'DELETE');
    assert.equal(
      kit.seen[2]?.url,
      'https://api.example/v1/projects/shop/services/web/domain?domain=shop.example.com',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a bucket is opened and closed on the same path, with no body', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    await kit.client.callTool({
      name: 'publish_resource',
      arguments: { project: 'shop', resource: 'files' },
    });
    assert.equal(kit.seen[0]?.method, 'PUT');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/resources/files/public');
    assert.equal(kit.seen[0]?.body, undefined);

    await kit.client.callTool({
      name: 'unpublish_resource',
      arguments: { project: 'shop', resource: 'files' },
    });
    assert.equal(kit.seen[1]?.method, 'DELETE');
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/resources/files/public');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The annotation tells a client to confirm; the description has to say what is
// being confirmed, because "destructive" alone does not read as "discloses".
test('publish_resource says who can read the bucket and what stays closed', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const publish = tools.find((t) => t.name === 'publish_resource')!;
    assert.equal(publish.annotations?.destructiveHint, true);
    assert.equal(publish.annotations?.idempotentHint, true);
    assert.match(String(publish.description), /anyone on the internet/i);
    assert.match(String(publish.description), /writing still needs the key/i);
    assert.match(String(publish.description), /_PUBLIC_URL/);
    assert.match(String(publish.description), /confirm/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a restore names the new resource in the path and the old one in the body', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    await kit.client.callTool({
      name: 'restore_resource',
      arguments: { project: 'shop', resource: 'db-restored', source: 'db' },
    });
    // Getting these the wrong way round would overwrite a live database, which
    // is the one thing this endpoint is built never to do.
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/resources/db-restored/restore');
    assert.deepEqual(kit.seen[0]?.body, { source: 'db' });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The restore is one call: gagarin creates the resource as the backup's type.
// An agent told to create it first would have to know that type, which for a
// destroyed source nothing but its backups records — so the tool must not ask.
test('a restore is one call and never asks for a type', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    const { tools } = await kit.client.listTools();
    const restore = tools.find((t) => t.name === 'restore_resource')!;
    assert.doesNotMatch(String(restore.description), /add_resource` to create/);
    // Answered before the data moves, so the description has to send the
    // agent to the place the outcome shows up.
    assert.match(String(restore.description), /restore\.state/);
    assert.equal('type' in (restore.inputSchema.properties ?? {}), false);

    await kit.client.callTool({
      name: 'restore_resource',
      arguments: { project: 'shop', resource: 'vec2', source: 'vec', storage_gb: 20 },
    });
    assert.equal(kit.seen.length, 1);
    assert.deepEqual(kit.seen[0]?.body, { source: 'vec', storage_gb: 20 });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// `extensions` is the whole set, so the three shapes mean three different
// things and must reach the engine as three different bodies: absent keeps what
// the postgres has, `[]` asks for none (and drops every one, guarded),
// and a list is exactly that list. A client that turned absent into `[]`, or
// dropped an empty array, would change the database by saying nothing.
test('add_resource passes extensions through: absent, empty and a list stay distinct', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    const { tools } = await kit.client.listTools();
    const add = tools.find((t) => t.name === 'add_resource')!;
    const ext = String((add.inputSchema.properties as any)?.extensions?.description);
    assert.match(ext, /postgres only/i);
    assert.match(ext, /whole set/i);
    assert.match(ext, /`\[\]` means none/);
    assert.match(ext, /no restart/i);
    assert.doesNotMatch(ext, /approval_required/);
    assert.match(ext, /asks no human/);
    assert.match(ext, /never CASCADEs/);
    assert.match(ext, /extensions_failed/);
    assert.match(ext, /pgvector is called \*\*`vector`\*\*/);

    await kit.client.callTool({
      name: 'add_resource',
      arguments: { project: 'shop', resource: 'db', type: 'postgres', size: 'small' },
    });
    await kit.client.callTool({
      name: 'add_resource',
      arguments: { project: 'shop', resource: 'db', type: 'postgres', extensions: [] },
    });
    await kit.client.callTool({
      name: 'add_resource',
      arguments: { project: 'shop', resource: 'db', type: 'postgres', extensions: ['vector', 'postgis'] },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/resources/db');
    assert.equal(kit.seen[0]?.method, 'PUT');
    assert.deepEqual(kit.seen[0]?.body, { type: 'postgres', size: 'small' });
    assert.equal('extensions' in (kit.seen[0]?.body as object), false);
    assert.deepEqual(kit.seen[1]?.body, { type: 'postgres', extensions: [] });
    assert.deepEqual(kit.seen[2]?.body, { type: 'postgres', extensions: ['vector', 'postgis'] });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a refusal comes back as an error result an agent can branch on', async () => {
  const kit = await connected(() =>
    json(
      {
        error: {
          code: 'approval_required',
          message: 'deleting shop needs human approval',
          fix_hint: 'we emailed you — click the button, then ask again',
        },
      },
      403,
    ),
  );
  try {
    const result: any = await kit.client.callTool({
      name: 'destroy_project',
      arguments: { project: 'shop' },
    });
    // isError rather than a thrown protocol error: the model has to see the code.
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^\[approval_required\] /);
    assert.match(textOf(result), /hint: we emailed you/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('with no credential the tools say why, and ask the engine nothing', async () => {
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: any) => {
    seen.push(String(input));
    return json({});
  }) as typeof fetch;

  const server = createServer(new Api('https://api.example', null));
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const { tools } = await client.listTools();
    for (const gone of ['login', 'claim']) {
      assert.ok(!tools.some((t) => t.name === gone), `${gone} went with email sign-in`);
    }

    const projects: any = await client.callTool({ name: 'projects', arguments: {} });
    assert.equal(projects.isError, true);
    assert.match(textOf(projects), /^\[unauthorized\]/);
    // And it says how to get one, on either transport.
    assert.match(textOf(projects), /OAuth/);
    assert.match(textOf(projects), /gg login/);
    assert.equal(seen.length, 0, 'a call with no credential is not worth making');
  } finally {
    globalThis.fetch = real;
    await client.close();
    await server.close();
  }
});

test('the guide is served and says what the CLI is still for', async () => {
  const kit = await connected(() => json({}));
  try {
    const { resources } = await kit.client.listResources();
    assert.ok(resources.some((r) => r.uri === 'gagarin://guide'));
    const read = await kit.client.readResource({ uri: 'gagarin://guide' });
    const text = String((read.contents[0] as any).text);
    assert.match(text, /gg ship/);
    assert.match(text, /cannot build/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  An email in a path segment.

  `encodeURIComponent` escapes `@`, and echo does not unescape a path parameter —
  it routes on the raw path and hands the handler exactly what arrived. So
  `bob%40example.com` reached `deleteMember` as that literal string,
  `mail.ParseAddress` refused it, and `unshare` answered `invalid_email` for
  every address anybody ever passed. There is no way to notice that from this
  side except by looking at the URL, which is what this does.
*/
test('an email survives the path it is put in', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    await kit.client.callTool({
      name: 'unshare',
      arguments: { project: 'shop', email: 'bob+ci@example.com' },
    });
    assert.equal(kit.seen[0]?.method, 'DELETE');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/members/bob+ci@example.com');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The other half of that rule: leaving `@` alone must not have left anything
// dangerous alone. A name carrying a slash or a query must stay inside its own
// segment rather than becoming more path. `=` stays as it is, exactly as Go's
// url.PathEscape leaves it — a segment containing one is still a segment, and
// the `?` that would have started a query is escaped.
test('a name cannot climb out of its segment', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({
      name: 'status',
      arguments: { project: '../../v1/credentials?x=1' },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/..%2F..%2Fv1%2Fcredentials%3Fx=1/status');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  Jobs.

  A job is the same PUT as a deploy with one field different, which is exactly
  the kind of thing that is easy to get wrong quietly: sending `kind` on the
  wrong call, or forgetting it and silently creating a service that crash-loops
  on a script that exited 0. Both halves are asserted.
*/
test('a run is a deploy with a kind, and answers the revision naming it', async () => {
  const kit = await connected(() => json({ name: 'migrate', kind: 'job', revision: 3 }));
  try {
    const result = await kit.client.callTool({
      name: 'run',
      arguments: {
        project: 'shop',
        service: 'migrate',
        image: 'reg/shop/migrate:v3',
        env: { DSN: 'from-deps' },
        deps: ['db'],
      },
    });
    assert.equal(kit.seen[0]?.method, 'PUT');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/services/migrate');
    assert.deepEqual(kit.seen[0]?.body, {
      image: 'reg/shop/migrate:v3',
      env: { DSN: 'from-deps' },
      deps: ['db'],
      kind: 'job',
    });
    // The revision is the run's name and the one thing a caller waiting on it
    // needs, so it has to survive back out through the tool result.
    assert.match(textOf(result), /"revision": 3/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run passes size g through as a string and describes it as a GPU size for runs only', async () => {
  const kit = await connected(() => json({ name: 'train', kind: 'job', revision: 1 }));
  try {
    await kit.client.callTool({
      name: 'run',
      arguments: { project: 'shop', service: 'train', image: 'reg/shop/train:v1', size: 'g' },
    });
    assert.equal((kit.seen[0]?.body as any).size, 'g');
    assert.equal((kit.seen[0]?.body as any).kind, 'job');

    const tools = (await kit.client.listTools()).tools;
    const size = (name: string) =>
      String(((tools.find((t) => t.name === name)?.inputSchema as any).properties.size ?? {}).description);
    assert.match(size('run'), /`g` is a GPU size, for runs only/);
    assert.match(size('run'), /\$3 an hour, billed by the minute like every size/);
    // No start-up charge: waiting for a machine is not billed, for g as for every size.
    assert.doesNotMatch(size('run'), /start-up/);
    assert.doesNotMatch(String(tools.find((t) => t.name === 'run')?.description), /start-up/);
    assert.match(size('run'), /three to six minutes/);
    // The engine owns the list, so the field stays a string; and deploy says nothing of g.
    assert.equal((tools.find((t) => t.name === 'run')?.inputSchema as any).properties.size.type, 'string');
    assert.doesNotMatch(size('deploy'), /GPU|`g`/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a deploy is never a job', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({
      name: 'deploy',
      arguments: { project: 'shop', service: 'web', image: 'reg/shop/web:1', port: 8080 },
    });
    assert.equal((kit.seen[0]?.body as any).kind, undefined);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run passes timeout_seconds through when given and omits it otherwise', async () => {
  const kit = await connected(() => json({ name: 'migrate', kind: 'job', revision: 1 }));
  try {
    const base = { project: 'shop', service: 'migrate', image: 'reg/shop/migrate:v3' };
    await kit.client.callTool({ name: 'run', arguments: { ...base, timeout_seconds: 90 } });
    assert.equal((kit.seen[0]?.body as any).timeout_seconds, 90);
    assert.equal((kit.seen[0]?.body as any).kind, 'job');
    await kit.client.callTool({ name: 'run', arguments: base });
    assert.ok(
      !('timeout_seconds' in (kit.seen[1]?.body as object)),
      'absent must mean keep the current timeout, not send a value',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run refuses a timeout outside 1..3600 or not whole before any call', async () => {
  const kit = await connected(() => json({}));
  try {
    const base = { project: 'shop', service: 'migrate', image: 'reg/shop/migrate:v3' };
    for (const bad of [0, 3601, 1.5, -1]) {
      const refused = await kit.client
        .callTool({ name: 'run', arguments: { ...base, timeout_seconds: bad } })
        .then((r) => r.isError === true)
        .catch(() => true);
      assert.ok(refused, `timeout_seconds ${bad} should be refused`);
    }
    assert.equal(kit.seen.length, 0, 'a refused timeout must never reach the API');
    for (const ok of [1, 3600]) {
      const r = await kit.client.callTool({
        name: 'run',
        arguments: { ...base, timeout_seconds: ok },
      });
      assert.ok(!r.isError, `timeout_seconds ${ok} is the edge of the range`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run passes ttl_seconds through when given and refuses it outside 60..28800', async () => {
  const kit = await connected(() => json({ name: 'migrate', kind: 'job', revision: 1 }));
  try {
    const base = { project: 'shop', service: 'migrate', image: 'reg/shop/migrate:v3' };
    for (const bad of [0, 1, 59, 28801, 60.5, -1]) {
      const refused = await kit.client
        .callTool({ name: 'run', arguments: { ...base, ttl_seconds: bad } })
        .then((r) => r.isError === true)
        .catch(() => true);
      assert.ok(refused, `ttl_seconds ${bad} should be refused`);
    }
    assert.equal(kit.seen.length, 0, 'a refused ttl must never reach the API');
    await kit.client.callTool({ name: 'run', arguments: { ...base, ttl_seconds: 28800 } });
    assert.equal((kit.seen[0]?.body as any).ttl_seconds, 28800);
    await kit.client.callTool({ name: 'run', arguments: base });
    assert.ok(
      !('ttl_seconds' in (kit.seen[1]?.body as object)),
      'absent must mean keep the current ttl, not send a value',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run passes schedule and time_zone through when given', async () => {
  const kit = await connected(() => json({ name: 'backup', kind: 'job', revision: 1 }));
  try {
    const base = { project: 'shop', service: 'backup', image: 'reg/shop/backup:v3' };
    await kit.client.callTool({
      name: 'run',
      arguments: { ...base, schedule: '0 3 * * *', time_zone: 'Europe/Berlin' },
    });
    assert.equal((kit.seen[0]?.body as any).schedule, '0 3 * * *');
    assert.equal((kit.seen[0]?.body as any).time_zone, 'Europe/Berlin');
    assert.equal((kit.seen[0]?.body as any).kind, 'job');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run omits schedule and time_zone when not given', async () => {
  const kit = await connected(() => json({ name: 'backup', kind: 'job', revision: 1 }));
  try {
    const base = { project: 'shop', service: 'backup', image: 'reg/shop/backup:v3' };
    await kit.client.callTool({ name: 'run', arguments: base });
    assert.ok(!('schedule' in (kit.seen[0]?.body as object)), 'absent schedule must not be sent');
    assert.ok(!('time_zone' in (kit.seen[0]?.body as object)), 'absent time_zone must not be sent');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('run refuses empty schedule or time_zone before any call', async () => {
  const kit = await connected(() => json({}));
  try {
    const base = { project: 'shop', service: 'backup', image: 'reg/shop/backup:v3' };
    const refused = await kit.client
      .callTool({ name: 'run', arguments: { ...base, schedule: '' } })
      .then((r) => r.isError === true)
      .catch(() => true);
    assert.ok(refused, 'empty schedule should be refused');
    const refused2 = await kit.client
      .callTool({ name: 'run', arguments: { ...base, time_zone: '' } })
      .then((r) => r.isError === true)
      .catch(() => true);
    assert.ok(refused2, 'empty time_zone should be refused');
    assert.equal(kit.seen.length, 0, 'a refused schedule/time_zone must never reach the API');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// A job has neither, and the engine refuses both with codes of their own. The
// schema is what stops an agent trying in the first place.
test('the run tool offers no port and no volume', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const run = tools.find((t) => t.name === 'run')!;
    const fields = Object.keys((run.inputSchema as any).properties);
    for (const absent of ['port', 'volume_path', 'volume_size_gb']) {
      assert.ok(!fields.includes(absent), `a job has no ${absent}`);
    }
    assert.deepEqual(fields.filter((f) => ['project', 'service', 'image'].includes(f)).sort(), [
      'image',
      'project',
      'service',
    ]);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  Handing a project over, from the agent's side.

  The thing worth pinning is that `transfer` is not a handover — it is an offer,
  and the tool has to be the sort of thing an agent reads and then tells its human
  "they have to click a link". The description carries that, and the description
  is the only documentation an agent ever sees.
*/
test('transfer offers a project rather than moving it', async () => {
  const kit = await connected(() => json({ offer: { to: 'them@example.com' } }));
  try {
    const tools = (await kit.client.listTools()).tools;
    const transfer = tools.find((t) => t.name === 'transfer');
    assert.ok(transfer, 'the transfer tool is missing');
    // An agent that reads this as "done" will tell its human the wrong thing.
    assert.match(String(transfer.description), /does not hand it over/i);
    assert.match(String(transfer.description), /press the button/i);

    await kit.client.callTool({
      name: 'transfer',
      arguments: { project: 'shop', email: 'them@example.com', name: 'shop-prod' },
    });
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/transfer');
    assert.deepEqual(kit.seen[0]?.body, { email: 'them@example.com', name: 'shop-prod' });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The name is optional, and an omitted one has to reach the engine as "keep the
// name it has" rather than as the string "undefined" — which is a legal project
// name-shaped thing and would silently rename somebody's project.
test('a transfer with no new name asks for no rename', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({
      name: 'transfer',
      arguments: { project: 'shop', email: 'them@example.com' },
    });
    assert.deepEqual(kit.seen[0]?.body, { email: 'them@example.com', name: '' });

    await kit.client.callTool({ name: 'untransfer', arguments: { project: 'shop' } });
    assert.equal(kit.seen[1]?.method, 'DELETE');
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/transfer');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  Annotations.

  These five hints are how a client decides whether to stop and ask a human
  before calling something, so a wrong one is not a cosmetic bug: a `set_deps`
  marked safe lets an agent withdraw an edge without anybody being warned that
  the call is about to stop dead and mail the owner, and a read that writes
  would be called as if nothing changed.

  The spec's defaults are the reason all five are asserted rather than the
  interesting ones: `destructiveHint` and `openWorldHint` default TRUE and
  `idempotentHint` defaults false, so a tool registered without annotations is
  presumed to be an open-world destroyer and nothing complains.
*/

test('every tool carries all five annotations', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    assert.ok(tools.length > 0, 'no tools were registered');
    for (const tool of tools) {
      const a = tool.annotations;
      assert.ok(a, `${tool.name} has no annotations at all`);
      assert.equal(typeof a.title, 'string', `${tool.name} needs an annotation title`);
      assert.ok(String(a.title).length > 0, `${tool.name} needs a non-empty annotation title`);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        assert.equal(
          typeof a[hint],
          'boolean',
          `${tool.name} leaves ${hint} to its default, which is the wrong answer`,
        );
      }
      // A read that also destroys is a contradiction a client cannot act on.
      if (a.readOnlyHint) {
        assert.equal(a.destructiveHint, false, `${tool.name} cannot be read-only and destructive`);
      }
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Taken from OPEN_WORLD rather than written again here, so a tool that starts
// reaching past the account is added to the list that says why, not only here.
test('the open-world tools are exactly OPEN_WORLD', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const open = tools.filter((t) => t.annotations?.openWorldHint !== false).map((t) => t.name);
    assert.deepEqual(open.sort(), [...OPEN_WORLD].sort());
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// A read that writes is not a read: a client that takes readOnlyHint at its
// word would call these as if nothing changed. The set is the engine's own
// recordRead call sites, named in READS_THAT_WRITE.
test('no tool that records a read claims to be read-only', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    for (const name of READS_THAT_WRITE) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `${name} is in READS_THAT_WRITE but is not a tool`);
      assert.equal(tool.annotations?.readOnlyHint, false, `${name} writes as it reads`);
      assert.equal(tool.annotations?.idempotentHint, false, `${name} changes ranking on every call`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  The invariant this whole classification exists to hold.

  An operation the engine refuses with `approval_required` stops dead and emails
  the account owner a button. An agent that was told the tool is safe will call
  it, be refused, and — if it has not been told why — retry. So every one of
  them is destructiveHint true, and the set is taken from APPROVAL_REQUIRED,
  which is the engine's own `requireElevation` call sites, rather than from a
  list written again here.

  The destructive tools are those plus the ones that replace or take away
  without asking anybody: see DESTRUCTIVE_WITHOUT_APPROVAL. Those are named,
  so destructive-and-silent cannot be added to by accident — a new one fails
  here until somebody puts it in that set on purpose.
*/
test('the tools that need a human are exactly the destructive ones', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const destructive = tools
      .filter((t) => t.annotations?.destructiveHint === true)
      .map((t) => t.name)
      .sort();

    assert.deepEqual(
      destructive,
      [...APPROVAL_REQUIRED, ...DESTRUCTIVE_WITHOUT_APPROVAL].sort(),
      'the destructive tools no longer match the operations that need approval',
    );

    // And the approval table names tools that exist. A rename that missed it
    // would otherwise leave the invariant asserting something about nothing.
    const names = new Set(tools.map((t) => t.name));
    for (const name of [...APPROVAL_REQUIRED, ...DESTRUCTIVE_WITHOUT_APPROVAL]) {
      assert.ok(names.has(name), `${name} is in the approval tables but is not a tool`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The pause, in the words an agent reads. Only the tools that really wait for a
// click say so — promising an email that never arrives would be worse than
// saying nothing, which is why the silent destroyers are excluded.
test('every tool that waits for a human says so in its description', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    for (const name of APPROVAL_REQUIRED) {
      const tool = tools.find((t) => t.name === name)!;
      assert.match(
        String(tool.description),
        /approval_required/,
        `${name} pauses for a human and does not say so`,
      );
    }
    for (const name of DESTRUCTIVE_WITHOUT_APPROVAL) {
      const tool = tools.find((t) => t.name === name)!;
      assert.doesNotMatch(
        String(tool.description),
        /approval_required/,
        `${name} does not go through approval and must not promise that it does`,
      );
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The graph is the firewall, so `[]` is not an empty request — it is every
// connection cut. An agent that reads this as a no-op causes an outage that
// reports nothing.
test('set_deps says what an empty list does', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const setDeps = tools.find((t) => t.name === 'set_deps')!;
    assert.match(String(setDeps.description), /empty list disconnects/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  No secret passes through these tools, in either direction (OpenAI's restricted
  data: access credentials and authentication secrets). Three ways one could
  come back, each pinned:

  - a tool whose answer is a credential — a resource's password, a new token;
  - a parameter that takes a map of values, which is how a key gets in. `deploy`
    and `run` keep `env` because leaving it out empties the environment, and
    their descriptions say it is configuration only;
  - an `external`, whose values the engine would ask for if this server let the
    call through.
*/
// Every tool, called with the least its schema accepts, against an engine that
// answers anything. None may ask a route whose answer is a credential: a
// resource's values, the project export (which renders every environment and
// each managed resource's password in the clear), or a newly minted token.
// Swept rather than listed, so a new tool that reaches one fails here.
const SECRET_ROUTES = [/\/secrets$/, /\/eject(\?|$)/, /^POST https:\/\/api\.example\/v1\/credentials$/];

function leastArguments(schema: any): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const name of schema.required ?? []) {
    const type = schema.properties[name]?.type;
    args[name] =
      type === 'integer' || type === 'number'
        ? 1
        : type === 'boolean'
          ? false
          : type === 'array'
            ? []
            : type === 'object'
              ? {}
              : 'x';
  }
  return args;
}

test('no tool returns a credential', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    for (const tool of tools) {
      await kit.client.callTool({ name: tool.name, arguments: leastArguments(tool.inputSchema) });
    }
    assert.ok(kit.seen.length > tools.length / 2, 'the sweep reached the engine too rarely to mean anything');
    for (const call of kit.seen) {
      const line = `${call.method} ${call.url}`;
      assert.ok(!SECRET_ROUTES.some((r) => r.test(line) || r.test(call.url)), `a tool asked ${line}`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The engine's hints are written for gg and the console, where sending the
// values is the next step. Through here they would ask an agent for a secret
// it has no parameter to pass, so the refusal becomes the gg command instead.
test('a refusal that would ask for a secret names the gg command instead', async () => {
  const cases = [
    {
      tool: 'rotate_resource',
      args: { project: 'shop', resource: 'openai' },
      code: 'env_required',
      gg: /gg resource rotate shop\/openai --env-file FILE/,
    },
    {
      tool: 'install_recipe',
      args: { project: 'demo', recipe: 'ab12cd34' },
      code: 'inputs_missing',
      gg: /gg recipe install ab12cd34 NEW_PROJECT --input NAME=FILE/,
    },
    {
      tool: 'update_recipe',
      args: { project: 'demo' },
      code: 'inputs_missing',
      gg: /gg recipe update demo --input NAME=FILE/,
    },
  ];
  for (const c of cases) {
    const kit = await connected(() =>
      json(
        { error: { code: c.code, message: 'values needed', fix_hint: 'send {"env":{"API_KEY":"sk-..."}}' } },
        400,
      ),
    );
    try {
      const result = await kit.client.callTool({ name: c.tool, arguments: c.args });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /\[secrets_not_here\]/, c.tool);
      assert.match(textOf(result), c.gg, c.tool);
      assert.doesNotMatch(
        textOf(result),
        /API_KEY|"env"|"inputs"/,
        `${c.tool} passed the engine's hint through`,
      );
    } finally {
      await kit[Symbol.asyncDispose]();
    }
  }
});

test('only deploy and run take a map of values, and both say it is never a secret', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const takesValues: string[] = [];
    for (const tool of tools) {
      for (const [param, schema] of Object.entries((tool.inputSchema as any).properties ?? {})) {
        const s = schema as { type?: string; additionalProperties?: unknown };
        if (s.type === 'object' && typeof s.additionalProperties === 'object') {
          takesValues.push(`${tool.name}.${param}`);
        }
      }
    }
    assert.deepEqual(takesValues.sort(), ['deploy.env', 'run.env']);
    for (const name of ['deploy', 'run']) {
      const env = (tools.find((t) => t.name === name)!.inputSchema as any).properties.env;
      assert.match(String(env.description), /never a secret/i, `${name}.env must say what it is not for`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('add_resource refuses an external and its values, and asks the engine nothing', async () => {
  const kit = await connected(() => json({}));
  try {
    const external = await kit.client.callTool({
      name: 'add_resource',
      arguments: { project: 'shop', resource: 'openai', type: 'external' },
    });
    assert.equal(external.isError, true);
    assert.match(textOf(external), /\[secrets_not_here\]/);
    assert.match(textOf(external), /gg resource add shop\/openai external --env-file/);

    const values = await kit.client.callTool({
      name: 'add_resource',
      arguments: { project: 'shop', resource: 'openai', type: 'external', env: { API_KEY: 'sk-a' } },
    });
    assert.equal(values.isError, true);
    assert.doesNotMatch(textOf(values), /sk-a/);
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// restore_resource fills a new resource and overwrites nothing, which is the
// whole reason it is not destructive. If that ever stops being true, this and
// its annotation both have to change.
test('restore_resource is non-destructive and says why', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const restore = tools.find((t) => t.name === 'restore_resource')!;
    assert.equal(restore.annotations?.destructiveHint, false);
    assert.match(String(restore.description), /never overwrites/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  The snapshot, so a tool cannot arrive unclassified.

  Registering one without annotations is a two-line change that reads as
  finished and quietly tells every client the thing is an open-world destroyer.
  This is what makes that a failing build with the tool's name in it.
*/
test('tools/list matches the recorded annotations', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const live: Record<string, SnapshotRow> = {};
    for (const t of [...tools].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const a = t.annotations!;
      live[t.name] = [
        String(a.title),
        a.readOnlyHint as boolean,
        a.destructiveHint as boolean,
        a.idempotentHint as boolean,
        a.openWorldHint as boolean,
      ];
    }
    assert.deepEqual(
      live,
      TOOLS_SNAPSHOT,
      'the tools changed; check the classification by hand, then update src/tools.snapshot.ts',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  ANNOTATIONS.md is the written reason for every hint — what a directory
  reviewer reads, and what the submission quotes. It is prose, so it is held
  to the tools here row by row: the same tools, the same four booleans, a
  reason for each, and † on exactly the ones that wait for a human.
*/
test('ANNOTATIONS.md gives every tool its real hints and a reason', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const doc = readFileSync(new URL('../ANNOTATIONS.md', import.meta.url), 'utf8');
    const rows = new Map<string, { hints: boolean[]; why: string }>();
    for (const m of doc.matchAll(/^\| `([a-z_]+)` \| (\w+) \| (\w+) \| (\w+) \| (\w+) \| (.*) \|$/gm)) {
      rows.set(m[1]!, { hints: [m[2], m[3], m[4], m[5]].map((h) => h === 'true'), why: m[6]!.trim() });
    }
    assert.deepEqual(
      [...rows.keys()].sort(),
      tools.map((t) => t.name).sort(),
      'ANNOTATIONS.md lists other tools',
    );
    for (const t of tools) {
      const row = rows.get(t.name)!;
      const a = t.annotations!;
      assert.deepEqual(
        row.hints,
        [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint],
        `${t.name}: ANNOTATIONS.md disagrees with the server`,
      );
      assert.ok(row.why.replace('†', '').trim().length > 20, `${t.name} needs a reason`);
      assert.equal(
        row.why.startsWith('†'),
        APPROVAL_REQUIRED.has(t.name),
        `${t.name}: † marks approval_required`,
      );
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The logs route reads its window from the query string (core#64). Absent
// values stay absent so the engine's defaults — the latest 200 lines of the
// last week — are the defaults, and a `next` passes back as `until` unchanged.
test('logs sends its window as a query string, and only what was given', async () => {
  const kit = await connected(() => json({ logs: 'a\n', source: 'store', next: null }));
  try {
    await kit.client.callTool({ name: 'logs', arguments: { project: 'shop', service: 'web' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/services/web/logs');

    await kit.client.callTool({
      name: 'logs',
      arguments: {
        project: 'shop',
        service: 'web',
        since: '2d',
        until: '2026-10-01T12:00:00.5+00:00',
        limit: 50,
        q: 'panic: x',
        previous: false,
      },
    });
    assert.equal(
      kit.seen[1]?.url,
      'https://api.example/v1/projects/shop/services/web/logs' +
        '?since=2d&until=2026-10-01T12%3A00%3A00.5%2B00%3A00&limit=50&q=panic%3A%20x&previous=false',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// What the engine does with previous=true and a window, said as it does it:
// until does not apply to the crashed container and is ignored, since still
// bounds it (core#64). "Ignores the window" sent agents to drop since, and
// told them until was harmless when the engine refused it.
test('logs describes previous as the engine treats it', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const props = (tools.find((t) => t.name === 'logs')!.inputSchema as any).properties;
    const previous = String(props.previous.description);
    assert.doesNotMatch(previous, /ignores the window/i);
    assert.match(previous, /until.*ignored/i);
    assert.match(previous, /since still/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  Project memory.

  Eight tools, each one path on the engine, and two things about them that are
  easy to be quietly wrong about: the query string a search or a get is built
  from — a list has to arrive comma-joined or the filter silently matches
  nothing — and what comes back. A memory answer is packed to a token budget
  and carries `text`, the service's own compact rendering; returning the JSON
  beside it would spend twice what the service exists to save. So these assert
  the URL, and that the tool answers `text` alone.
*/
test('a briefing is one GET with its budget, and answers the rendered text', async () => {
  const kit = await connected(() =>
    json({ text: '# shop\n#1 overview · What shop is · 40t', project: 'abc123', memories: [] }),
  );
  try {
    const result = await kit.client.callTool({
      name: 'memory_briefing',
      arguments: { project: 'shop', budget: 800 },
    });
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory/briefing?budget=800');
    // The text and nothing else — no JSON envelope repeating it.
    assert.equal(textOf(result), '# shop\n#1 overview · What shop is · 40t');

    // Absent budget is absent, not `budget=undefined`.
    await kit.client.callTool({ name: 'memory_briefing', arguments: { project: 'shop' } });
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/memory/briefing');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a search joins its lists with commas and escapes its query', async () => {
  const kit = await connected(() => json({ text: 'hits' }));
  try {
    await kit.client.callTool({
      name: 'memory_search',
      arguments: {
        project: 'shop',
        query: 'why raw body?',
        k: 5,
        kinds: ['gotcha', 'decision'],
        tags: ['stripe', 'webhooks'],
        paths: ['src/api', 'src/hooks/stripe.ts'],
        budget: 600,
      },
    });
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(
      kit.seen[0]?.url,
      'https://api.example/v1/projects/shop/memory' +
        '?query=why%20raw%20body%3F&k=5&kinds=gotcha,decision&tags=stripe,webhooks' +
        '&paths=src%2Fapi,src%2Fhooks%2Fstripe.ts&budget=600',
    );

    // No query is browsing by rank, and it is the same route with nothing on it.
    await kit.client.callTool({ name: 'memory_search', arguments: { project: 'shop' } });
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/memory');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a get asks the search route for ids, and related walks from one id', async () => {
  const kit = await connected(() => json({ text: 'full memories' }));
  try {
    const got = await kit.client.callTool({
      name: 'memory_get',
      arguments: { project: 'shop', ids: [12, 31] },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory?ids=12,31');
    assert.equal(textOf(got), 'full memories');

    await kit.client.callTool({
      name: 'memory_related',
      arguments: { project: 'shop', id: 12, hops: 3, budget: 500 },
    });
    assert.equal(kit.seen[1]?.method, 'GET');
    assert.equal(
      kit.seen[1]?.url,
      'https://api.example/v1/projects/shop/memory/12/related?hops=3&budget=500',
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('remember POSTs the memory whole and answers what the service said', async () => {
  const kit = await connected(() =>
    json({ saved: true, id: 7, tokens: 48, text: 'Saved #7 (48t) in abc123.' }, 201),
  );
  try {
    const result = await kit.client.callTool({
      name: 'remember',
      arguments: {
        project: 'shop',
        kind: 'gotcha',
        title: 'Stripe webhooks need the raw body',
        body: 'express.json() must not run before the webhook route.',
        tags: ['stripe'],
        paths: ['src/hooks/stripe.ts'],
        links: [3],
        importance: 4,
      },
    });
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory');
    // project names the path; everything else is the body, as given, and
    // nothing the caller left out is invented here.
    assert.deepEqual(kit.seen[0]?.body, {
      kind: 'gotcha',
      title: 'Stripe webhooks need the raw body',
      body: 'express.json() must not run before the webhook route.',
      tags: ['stripe'],
      paths: ['src/hooks/stripe.ts'],
      links: [3],
      importance: 4,
    });
    assert.equal(textOf(result), 'Saved #7 (48t) in abc123.');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The refusal that matters most: the right next move is to update or link one
// of the memories it collided with, and the agent cannot do that without seeing
// them. The envelope stays as every other refusal; what the engine sent beside
// it is appended, not dropped.
test('a duplicate refusal shows the near-duplicates it collided with', async () => {
  const kit = await connected(() =>
    json(
      {
        error: {
          code: 'memory_duplicate',
          message: 'not saved: a near-duplicate exists',
          fix_hint: 'update or supersede one of the listed memories, or force',
        },
        duplicates: [
          { seq: 12, kind: 'gotcha', title: 'Stripe webhooks need the raw body', similarity: 0.91 },
        ],
        text: 'Not saved — near-duplicate of:\n#12 gotcha · Stripe webhooks need the raw body [0.91]',
      },
      409,
    ),
  );
  try {
    const result: any = await kit.client.callTool({
      name: 'remember',
      arguments: { project: 'shop', kind: 'gotcha', title: 'Raw body for Stripe', body: 'same fact' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^\[memory_duplicate\] not saved/);
    assert.match(textOf(result), /hint: update or supersede/);
    // The service's own rendering of the collision, after the envelope.
    assert.match(textOf(result), /#12 gotcha · Stripe webhooks need the raw body/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The same refusal with the duplicates but no rendering: the engine's JSON is
// shown, because losing them is the one outcome that is not acceptable.
test('a refusal with extra fields and no text shows them as JSON', async () => {
  const kit = await connected(() =>
    json(
      {
        error: { code: 'memory_duplicate', message: 'not saved' },
        duplicates: [{ seq: 12, title: 'Stripe webhooks need the raw body' }],
      },
      409,
    ),
  );
  try {
    const result: any = await kit.client.callTool({
      name: 'remember',
      arguments: { project: 'shop', kind: 'gotcha', title: 't', body: 'b' },
    });
    assert.match(textOf(result), /^\[memory_duplicate\] not saved\n/);
    assert.match(textOf(result), /"seq": 12/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// And every other refusal is untouched by that: an envelope alone renders as
// it always has, with nothing appended.
test('a plain refusal renders exactly as before', async () => {
  const kit = await connected(() =>
    json(
      { error: { code: 'project_not_found', message: 'no such project', fix_hint: 'try `projects`' } },
      404,
    ),
  );
  try {
    const result: any = await kit.client.callTool({
      name: 'memory_briefing',
      arguments: { project: 'nope' },
    });
    assert.equal(textOf(result), '[project_not_found] no such project\nhint: try `projects`');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a memory answer without text falls back to the JSON, like every other tool', async () => {
  const kit = await connected(() => json({ project: 'abc123', memories: [] }));
  try {
    const result = await kit.client.callTool({ name: 'memory_briefing', arguments: { project: 'shop' } });
    assert.match(textOf(result), /"project": "abc123"/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('an update PATCHes only the fields given, and can archive', async () => {
  const kit = await connected(() => json({ id: 12, text: 'Updated #12.' }));
  try {
    const result = await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 12, status: 'archived', tags: ['old'] },
    });
    assert.equal(kit.seen[0]?.method, 'PATCH');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory/12');
    assert.deepEqual(kit.seen[0]?.body, { status: 'archived', tags: ['old'] });
    assert.equal(textOf(result), 'Updated #12.');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The bug this guards: `archived: true` in place of `status: "archived"` was
// stripped in silence, an empty PATCH went out, and the engine answered
// `Updated #4.` — the same words as an update that worked.
test('an update with a field the schema does not name is refused, and nothing is sent', async () => {
  const kit = await connected(() => json({ id: 4, text: 'Updated #4.' }));
  try {
    const result: any = await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 4, archived: true },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /archived/);
    assert.doesNotMatch(textOf(result), /Updated/);
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('an update naming no field is refused, and nothing is sent', async () => {
  const kit = await connected(() => json({ id: 4, text: 'Updated #4.' }));
  try {
    const result: any = await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 4 },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^\[nothing_to_update\] nothing to update on #4/);
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Not only memory_update: every tool refuses a key it does not declare, so the
// schema enforced is the schema advertised.
test('every tool refuses an argument it does not name', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    for (const t of tools) {
      assert.equal((t.inputSchema as any).additionalProperties, false, `${t.name} advertises extra keys`);
    }
    const result: any = await kit.client.callTool({
      name: 'set_alerts',
      arguments: { project: 'shop', url: 'https://ntfy.example' },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /url/);
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Linking is one POST naming every target; unlinking is one DELETE naming one.
// Two tools rather than one with a `remove` flag, because a removal of several
// would be several calls from one tool, and every tool here is exactly one.
test('a link is one POST and an unlink is one DELETE', async () => {
  const kit = await connected(() => json({ text: 'Linked #12 ↔ #31, #40.' }));
  try {
    const linked = await kit.client.callTool({
      name: 'memory_link',
      arguments: { project: 'shop', id: 12, to: [31, 40], note: 'same webhook' },
    });
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory/12/links');
    assert.deepEqual(kit.seen[0]?.body, { to: [31, 40], note: 'same webhook' });
    assert.equal(textOf(linked), 'Linked #12 ↔ #31, #40.');

    await kit.client.callTool({
      name: 'memory_unlink',
      arguments: { project: 'shop', id: 12, other: 31 },
    });
    assert.equal(kit.seen[1]?.method, 'DELETE');
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/memory/12/links/31');
    assert.equal(kit.seen[1]?.body, undefined);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

/*
  Keys, freshness and review: fields the memory service took on, which the
  engine forwards untouched. All this server has to do is declare them and pass
  them on, so these assert exactly that — the query string or the body as it
  leaves — plus the one refusal made here rather than there.
*/
test('a briefing passes focus and paths on, so it is tailored to the task', async () => {
  const kit = await connected(() => json({ text: 'Relevant to focus:\n#4 gotcha · Raw body · 30t' }));
  try {
    const result = await kit.client.callTool({
      name: 'memory_briefing',
      arguments: {
        project: 'shop',
        focus: 'stripe webhooks & retries',
        paths: ['src/hooks', 'src/api/pay.ts'],
        budget: 1200,
      },
    });
    assert.equal(
      kit.seen[0]?.url,
      'https://api.example/v1/projects/shop/memory/briefing' +
        '?focus=stripe%20webhooks%20%26%20retries&paths=src%2Fhooks,src%2Fapi%2Fpay.ts&budget=1200',
    );
    assert.equal(textOf(result), 'Relevant to focus:\n#4 gotcha · Raw body · 30t');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a get reads by key as well as by id', async () => {
  const kit = await connected(() => json({ text: '#15 state · Current deploy [deploy/current]' }));
  try {
    const got = await kit.client.callTool({
      name: 'memory_get',
      arguments: { project: 'shop', keys: ['deploy/current', 'owner:billing'] },
    });
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(
      kit.seen[0]?.url,
      'https://api.example/v1/projects/shop/memory?keys=deploy%2Fcurrent,owner%3Abilling',
    );
    assert.equal(textOf(got), '#15 state · Current deploy [deploy/current]');

    await kit.client.callTool({
      name: 'memory_get',
      arguments: { project: 'shop', ids: [3], keys: ['deploy/current'] },
    });
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/memory?ids=3&keys=deploy%2Fcurrent');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// With neither, the route would be the search route with nothing on it — a
// browse by rank answered as if it were the memories asked for.
test('a get naming neither ids nor keys is refused, and nothing is sent', async () => {
  const kit = await connected(() => json({ text: 'a browse by rank' }));
  try {
    for (const args of [{}, { ids: [] }, { keys: [] }, { ids: [], keys: [] }]) {
      const result: any = await kit.client.callTool({
        name: 'memory_get',
        arguments: { project: 'shop', ...args },
      });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /^\[nothing_to_get\] nothing to read: name at least one id or key/);
      assert.doesNotMatch(textOf(result), /browse/);
    }
    assert.equal(kit.seen.length, 0);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('remember passes a key on in the body', async () => {
  const kit = await connected(() =>
    json({ id: 15, text: 'Replaced #12 (key deploy/current); its links moved to #15.' }, 201),
  );
  try {
    const result = await kit.client.callTool({
      name: 'remember',
      arguments: {
        project: 'shop',
        kind: 'state',
        title: 'Current deploy',
        body: 'v1.4, rolled out 2026-10-26.',
        key: 'deploy/current',
      },
    });
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.deepEqual(kit.seen[0]?.body, {
      kind: 'state',
      title: 'Current deploy',
      body: 'v1.4, rolled out 2026-10-26.',
      key: 'deploy/current',
    });
    assert.equal(textOf(result), 'Replaced #12 (key deploy/current); its links moved to #15.');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('an update clears a key with null, and confirms or disputes', async () => {
  const kit = await connected(() => json({ id: 12, text: 'Updated #12.' }));
  try {
    await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 12, key: null },
    });
    assert.equal(kit.seen[0]?.method, 'PATCH');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory/12');
    // null goes as null — it is the clear — and is not dropped as absent.
    assert.deepEqual(kit.seen[0]?.body, { key: null });

    await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 12, confirm: true },
    });
    assert.deepEqual(kit.seen[1]?.body, { confirm: true });

    await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 12, dispute: true, key: 'deploy/current' },
    });
    assert.deepEqual(kit.seen[2]?.body, { dispute: true, key: 'deploy/current' });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('the nothing-to-update hint names the new fields', async () => {
  const kit = await connected(() => json({}));
  try {
    const result: any = await kit.client.callTool({
      name: 'memory_update',
      arguments: { project: 'shop', id: 4 },
    });
    assert.match(textOf(result), /hint: .*\bkey\b/);
    assert.match(textOf(result), /hint: .*\bconfirm\b/);
    assert.match(textOf(result), /hint: .*\bdispute\b/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('a review is one GET with its budget, and answers the rendered text', async () => {
  const kit = await connected(() =>
    json({ text: 'Review of shop\nDisputed:\n#9 gotcha · Old webhook secret ⚠ disputed', sections: [] }),
  );
  try {
    const result = await kit.client.callTool({
      name: 'memory_review',
      arguments: { project: 'shop', budget: 900 },
    });
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/memory/review?budget=900');
    assert.equal(textOf(result), 'Review of shop\nDisputed:\n#9 gotcha · Old webhook secret ⚠ disputed');

    await kit.client.callTool({ name: 'memory_review', arguments: { project: 'shop' } });
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/memory/review');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Export and import are for people and scripts, and a tool definition costs
// tokens in every session; neither is offered.
test('memory export and import are not tools', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const names = tools.map((t) => t.name);
    for (const absent of ['memory_export', 'memory_import', 'export', 'import']) {
      assert.ok(!names.includes(absent), `${absent} must not be offered`);
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The rules an agent cannot find out by trying, in the words it reads. Each is
// on the tool where it is needed, because the description is the only
// documentation a tool call ever sees.
test('the memory tools carry the rules that cannot be discovered by trying', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const by = (name: string) => String(tools.find((t) => t.name === name)!.description);
    assert.match(by('memory_briefing'), /call this first/i);
    assert.match(by('memory_search'), /before exploring code/i);
    assert.match(by('remember'), /one fact per memory, in english/i);
    assert.match(by('remember'), /memory_duplicate/);
    assert.match(by('remember'), /never put a secret in a key, a tag or a path/i);
    assert.match(by('remember'), /do not store credentials in memory/i);
    assert.match(by('remember'), /needs editor/i);
    assert.match(by('memory_briefing'), /needs viewer/i);
    assert.match(by('memory_briefing'), /last 7 days|past 7 days/i);
    assert.match(by('memory_briefing'), /`focus`/);
    assert.match(by('memory_get'), /by key/i);
    // A key is stored in the clear, like tags and paths, and the tool says so.
    assert.match(by('remember'), /kind, key, tags and paths are not/i);
    assert.match(by('memory_update'), /key, tags and paths are not encrypted/i);
    assert.match(by('memory_update'), /`confirm`/);
    assert.match(by('memory_update'), /`dispute`/);
    assert.match(by('memory_update'), /editing the title or body also counts as confirming/i);
    assert.match(by('memory_review'), /housekeeping/i);
    assert.match(by('memory_review'), /disputed/i);
    assert.match(by('memory_review'), /needs viewer/i);
    // The kinds are named once, on the field, because a wrong one is refused
    // only after the body was written — and as prose, not an enum, so the
    // engine's list stays the list.
    const remember = tools.find((t) => t.name === 'remember')!;
    const props = (remember.inputSchema as any).properties;
    assert.match(String(props.key.description), /deploy\/current/);
    assert.match(String(props.key.description), /not encrypted/i);
    const update = (tools.find((t) => t.name === 'memory_update')!.inputSchema as any).properties;
    assert.match(String(update.key.description), /null clears it/);
    assert.match(String(update.confirm.description), /still true/);
    assert.match(String(update.dispute.description), /probably wrong/);
    const briefing = (tools.find((t) => t.name === 'memory_briefing')!.inputSchema as any).properties;
    assert.match(String(briefing.focus.description), /about to work on/);
    assert.match(String(briefing.paths.description), /you will touch/);
    assert.match(
      String(props.kind.description),
      /overview, architecture, decision, convention, gotcha, howto, reference, state/,
    );
    assert.equal(props.kind.enum, undefined);
    // No numeric limit of the service is repeated in a schema here.
    for (const field of ['title', 'body', 'tags', 'links']) {
      for (const bound of ['maxLength', 'maxItems', 'minLength']) {
        assert.equal(props[field][bound], undefined, `${field} copies ${bound} from the service`);
      }
    }
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Which project a repository is has to survive to the next session, and the
// two tools that establish it are where the habit is taught.
test('the project tools and the guide say to note the project in .gagarin.json', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    for (const name of ['create_project', 'projects']) {
      assert.match(String(tools.find((t) => t.name === name)!.description), /\.gagarin\.json/);
    }
    const read = await kit.client.readResource({ uri: 'gagarin://guide' });
    const text = String((read.contents[0] as any).text);
    assert.match(text, /\.gagarin\.json/);
    assert.match(text, /note, not configuration/i);
    assert.match(text, /prefer the id/i);
    assert.match(text, /memory_briefing/);
    assert.match(text, /never put a secret in a key, a tag or a path/i);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// Opting in carries nothing: the engine refuses a body naming a server, topic or
// token, so the tool neither sends one nor accepts one to send.
test('set_alerts opts the caller in with no body, and refuses the ntfy keys', async () => {
  const kit = await connected(() => json({ enabled: true, devices: 0 }));
  try {
    await kit.client.callTool({ name: 'set_alerts', arguments: { project: 'shop' } });
    assert.equal(kit.seen[0]?.method, 'PUT');
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/alerts');
    assert.equal(kit.seen[0]?.body, undefined);

    for (const key of ['server', 'topic', 'token']) {
      const result: any = await kit.client.callTool({
        name: 'set_alerts',
        arguments: { project: 'shop', [key]: 'x' },
      });
      assert.equal(result.isError, true, key);
    }
    assert.equal(kit.seen.length, 1);

    const tool = (await kit.client.listTools()).tools.find((t) => t.name === 'set_alerts');
    assert.deepEqual(Object.keys((tool?.inputSchema as any).properties), ['project']);
    assert.match(tool?.description ?? '', /my\.gagarin\.cloud/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('alerts returns the opt-in state and the recent notifications', async () => {
  const kit = await connected((c) =>
    c.url.endsWith('/notifications?limit=10')
      ? json({ notifications: [{ id: '1', title: 'web is down', resolved: false }], next: null })
      : json({ enabled: true, devices: 2 }),
  );
  try {
    const result: any = await kit.client.callTool({ name: 'alerts', arguments: { project: 'shop' } });
    assert.deepEqual(
      kit.seen.map((c) => `${c.method} ${c.url}`),
      [
        'GET https://api.example/v1/projects/shop/alerts',
        'GET https://api.example/v1/projects/shop/notifications?limit=10',
      ],
    );
    const text = textOf(result);
    assert.match(text, /"devices": ?2/);
    assert.match(text, /web is down/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('test_alerts and alerts_off reach their routes', async () => {
  const kit = await connected(() => json({ ok: true }));
  try {
    await kit.client.callTool({ name: 'test_alerts', arguments: { project: 'shop' } });
    await kit.client.callTool({ name: 'alerts_off', arguments: { project: 'shop' } });
    assert.deepEqual(
      kit.seen.map((c) => `${c.method} ${c.url}`),
      [
        'POST https://api.example/v1/projects/shop/alerts/test',
        'DELETE https://api.example/v1/projects/shop/alerts',
      ],
    );
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test("referrals is a read of the caller's own /v1/referrals, and cannot write", async () => {
  const body = {
    eligible: true,
    code: '7K3M9QXA',
    link: 'https://gagarin.cloud/?ref=7K3M9QXA',
    totals: { invited: 1 },
    invited: [{ display: 'alice', earned_micro_usd: 15000000 }],
  };
  const kit = await connected(() => json(body));
  try {
    const tool = (await kit.client.listTools()).tools.find((t) => t.name === 'referrals');
    assert.ok(tool, 'referrals is missing');
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    // No arguments: there is nothing to name, so no way to ask about somebody else.
    assert.deepEqual(Object.keys((tool.inputSchema as any).properties ?? {}), []);

    const result: any = await kit.client.callTool({ name: 'referrals', arguments: {} });
    assert.deepEqual(
      kit.seen.map((c) => `${c.method} ${c.url}`),
      ['GET https://api.example/v1/referrals'],
    );
    assert.equal(kit.seen[0]?.body, undefined);
    assert.match(textOf(result), /7K3M9QXA/);
    // What the link earned, never who signed up through it.
    assert.match(textOf(result), /15000000/);
    assert.doesNotMatch(textOf(result), /alice/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('referrals passes an engine refusal through', async () => {
  const kit = await connected(() => json({ error: { code: 'unauthorized', message: 'no' } }, 401));
  try {
    const result: any = await kit.client.callTool({ name: 'referrals', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /unauthorized/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// ─── recipes ───────────────────────────────────────────────────────────────

test("recipes GETs the caller's own recipes", async () => {
  const kit = await connected(() => json([]));
  try {
    await kit.client.callTool({ name: 'recipes', arguments: {} });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/recipes');
    assert.equal(kit.seen[0]?.method, 'GET');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('recipe GETs the latest, or one version', async () => {
  const kit = await connected(() => json({ id: 'ab12cd34' }));
  try {
    await kit.client.callTool({ name: 'recipe', arguments: { recipe: 'ab12cd34' } });
    await kit.client.callTool({ name: 'recipe', arguments: { recipe: 'ab12cd34', version: '1.2.0' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/recipes/ab12cd34');
    assert.equal(kit.seen[0]?.method, 'GET');
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/recipes/ab12cd34/versions/1.2.0');
    assert.equal(kit.seen[1]?.method, 'GET');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('snap_recipe POSTs the snap with the options it was given', async () => {
  const kit = await connected(() => json({ floor: '1.0.0' }));
  try {
    await kit.client.callTool({
      name: 'snap_recipe',
      arguments: { project: 'shop', name: 'shop', dry_run: true, notes: 'first' },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/snap');
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.deepEqual(kit.seen[0]?.body, { name: 'shop', dry_run: true, notes: 'first' });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('install_recipe POSTs the recipe and version', async () => {
  const kit = await connected(() => json({}, 202));
  try {
    await kit.client.callTool({
      name: 'install_recipe',
      arguments: { project: 'new-shop', recipe: 'ab12cd34', version: '1.0.0' },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/new-shop/recipe');
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.deepEqual(kit.seen[0]?.body, { recipe: 'ab12cd34', version: '1.0.0' });
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// A recipe's inputs are the deployer's secrets, so they go through
// `gg recipe install --input NAME=FILE` and never here. The finishing call of a
// recipe without inputs is the same call again, carrying nothing.
test('install_recipe never carries inputs, and a client that sends some is refused', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({ name: 'install_recipe', arguments: { project: 'p', recipe: 'ab12cd34' } });
    await kit.client.callTool({ name: 'install_recipe', arguments: { project: 'p', recipe: 'ab12cd34' } });
    assert.deepEqual(
      kit.seen.map((c) => c.body),
      [{ recipe: 'ab12cd34' }, { recipe: 'ab12cd34' }],
    );

    const sent = await kit.client.callTool({
      name: 'install_recipe',
      arguments: {
        project: 'p',
        recipe: 'ab12cd34',
        inputs: { database: { DATABASE_URL: 'postgres://u:p@h/db' } },
      },
    });
    assert.equal(sent.isError, true);
    assert.equal(kit.seen.length, 2);

    // An unknown key is refused, not dropped.
    const refused = await kit.client.callTool({
      name: 'install_recipe',
      arguments: { project: 'p', recipe: 'ab12cd34', input: {} },
    });
    assert.equal(refused.isError, true);
    assert.equal(kit.seen.length, 2);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('recipe_install GETs the install state', async () => {
  const kit = await connected(() => json({ state: 'copying' }));
  try {
    await kit.client.callTool({ name: 'recipe_install', arguments: { project: 'p' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/p/recipe');
    assert.equal(kit.seen[0]?.method, 'GET');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('remove_recipe DELETEs the recipe, or one version', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({ name: 'remove_recipe', arguments: { recipe: 'ab12cd34' } });
    await kit.client.callTool({ name: 'remove_recipe', arguments: { recipe: 'ab12cd34', version: '1.1.0' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/recipes/ab12cd34');
    assert.equal(kit.seen[0]?.method, 'DELETE');
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/recipes/ab12cd34/versions/1.1.0');
    assert.equal(kit.seen[1]?.method, 'DELETE');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('recipe_diff POSTs to the diff path and is annotated as a read', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({ name: 'recipe_diff', arguments: { project: 'p', version: '1.1.0' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/p/recipe/diff');
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.deepEqual(kit.seen[0]?.body, { version: '1.1.0' });
    const { tools } = await kit.client.listTools();
    assert.equal(tools.find((t) => t.name === 'recipe_diff')?.annotations?.readOnlyHint, true);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('update_recipe POSTs the update with force, and never inputs', async () => {
  const kit = await connected(() => json({}));
  try {
    await kit.client.callTool({
      name: 'update_recipe',
      arguments: { project: 'p', version: '1.1.0', force: true },
    });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/p/recipe/update');
    assert.equal(kit.seen[0]?.method, 'POST');
    assert.deepEqual(kit.seen[0]?.body, { version: '1.1.0', force: true });

    const sent = await kit.client.callTool({
      name: 'update_recipe',
      arguments: { project: 'p', inputs: { db: { URL: 'postgres://u:p@h/db' } } },
    });
    assert.equal(sent.isError, true);
    assert.equal(kit.seen.length, 1);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

// The project read is passed through as it is; with a service the range read
// is asked for the window and answered as a summary, not as points.
test('metrics reads the project, or summarises one service over a window', async () => {
  const kit = await connected((seen) =>
    seen.url.includes('/services/')
      ? json({
          service: 'web',
          window: '7d',
          step: 3600,
          limits: { memory: 1000, disk: null },
          series: {
            memory: [
              [1, 500],
              [2, 900],
              [3, 700],
            ],
          },
        })
      : json({ services: [{ service: 'web', kind: 'container' }], windows: ['1h', '24h', '7d', '30d'] }),
  );
  try {
    const project = await kit.client.callTool({ name: 'metrics', arguments: { project: 'shop' } });
    assert.equal(kit.seen[0]?.url, 'https://api.example/v1/projects/shop/metrics');
    assert.match(textOf(project), /"services"/);

    const one = await kit.client.callTool({
      name: 'metrics',
      arguments: { project: 'shop', service: 'web', window: '7d' },
    });
    assert.equal(kit.seen[1]?.url, 'https://api.example/v1/projects/shop/services/web/metrics?window=7d');
    const body = JSON.parse(textOf(one));
    assert.equal(body.series.memory.peak, 900);
    assert.equal(body.series.memory.last, 700);
    assert.equal(body.series.memory.last_at, 3);
    assert.equal(body.series.memory.peak_pct_of_limit, 90);
    assert.equal(body.series.memory.unit, 'bytes');
    assert.equal(body.series.points, undefined);

    await kit.client.callTool({ name: 'metrics', arguments: { project: 'shop', service: 'web' } });
    assert.equal(kit.seen[2]?.url, 'https://api.example/v1/projects/shop/services/web/metrics');

    const bad = await kit.client.callTool({
      name: 'metrics',
      arguments: { project: 'shop', service: 'web', window: '2h' },
    });
    assert.ok(bad.isError, 'a window the engine does not know is refused before it is sent');
    assert.equal(kit.seen.length, 3);

    // A window without a service would be the project's figures now, read as history.
    const projectWindow = await kit.client.callTool({
      name: 'metrics',
      arguments: { project: 'shop', window: '7d' },
    });
    assert.ok(projectWindow.isError);
    assert.match(textOf(projectWindow), /\[window_needs_service\]/);
    assert.equal(kit.seen.length, 3, 'refused before it is sent');
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('metrics_unavailable reaches the agent with its code', async () => {
  const kit = await connected(() =>
    json({ error: { code: 'metrics_unavailable', message: 'store down', fix_hint: 'try again' } }, 503),
  );
  try {
    const r = await kit.client.callTool({ name: 'metrics', arguments: { project: 'shop' } });
    assert.ok(r.isError);
    assert.match(textOf(r), /\[metrics_unavailable\]/);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});

test('the alerts tool lists the resource alerts', async () => {
  const kit = await connected(() => json({}));
  try {
    const { tools } = await kit.client.listTools();
    const d = String(tools.find((t) => t.name === 'set_alerts')!.description);
    for (const kind of ['memory_high', 'cpu_high', 'disk_high', 'errors_high'])
      assert.ok(d.includes(kind), kind);
  } finally {
    await kit[Symbol.asyncDispose]();
  }
});
