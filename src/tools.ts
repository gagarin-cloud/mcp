/*
  Every tool this server offers, and nothing else.

  Each one is a path on the gagarin API, a shape for its arguments, and a
  sentence saying the rule a caller most needs to know before using it. There is
  no logic here beyond that: no caching, no retries, no client-side validation of
  things the engine validates, and no second opinion about what any answer means.

  Four deliberate absences, because a tool that half works is worse than one
  that does not exist:

   - **No build and no push.** `gg ship`, `gg build`, `gg push` and
     `gg registry copy` shell out to docker on the machine holding the source.
     A server reachable at mcp.gagarin.cloud has neither the source nor a docker
     daemon, and pretending otherwise would produce a `deploy` that fails at pull
     time with an error that reads like a registry fault. `deploy` here runs an
     image that is already in gagarin's registry; getting one there is the CLI's
     job, and the tool descriptions say so rather than leaving it to be found out.
   - **No tunnel.** `gg connect` binds a local port. There is no local anything
     on the other end of an MCP call.
   - **No list of resource types, sizes or scopes.** The engine owns those and
     its refusals name them. A zod enum here would be a second list in a second
     repository, wrong on the day a type is added — which this codebase has
     already done once, in `gg`, about this exact family of values.
   - **No recipe source URL editor.** The engine's `PATCH /v1/recipes/:recipe`
     sets `source_url`, and nothing here calls it: `snap_recipe` takes a
     `source_url` and the next snap sets it, and `gg` has no subcommand for it
     either.
*/

import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { Api, ApiFailure } from './api.js';
import { summarizeRange, type RangeRead } from './metrics.js';

/**
 * Escape one value for use as a single path segment.
 *
 * Not plain `encodeURIComponent`, because it escapes `@` and that breaks an
 * email. Echo does not unescape a path parameter — it routes on the raw path and
 * hands the handler exactly the bytes that were sent — so `bob%40example.com`
 * arrives at `deleteMember` as that literal string, `mail.ParseAddress` refuses
 * it, and `unshare` answers `invalid_email` for a perfectly good address. `gg`
 * does not have this bug because Go's `url.PathEscape` leaves `@` alone, and
 * this is that rule: the sub-delimiters below are the ones RFC 3986 permits
 * unescaped inside a segment.
 *
 * Everything that would change the shape of the URL is still escaped — a slash,
 * a question mark, a hash, a semicolon, a comma, a space — so a name that tried
 * to climb out of its segment cannot.
 */
const seg = (s: string) =>
  encodeURIComponent(s).replace(/%(?:40|24|26|2B|3D|3A)/g, (m) => decodeURIComponent(m));

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

/**
 * One rendering of an answer, and it is the engine's own JSON.
 *
 * Deliberately not a table, a summary or a sentence of our own. The engine
 * already writes the prose that matters — every service, ledger line and
 * connection carries a `sentence` field written there precisely so a terminal
 * and a dashboard cannot describe the same row differently — and a third
 * renderer here would be a third opinion to keep in step. What a model needs is
 * the facts in a shape it can branch on, which is what this is.
 */
function ok(value: unknown): ToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }] };
}

/**
 * A failure, in the shape `gg` prints it: `[code] message` and a `hint:` line.
 *
 * isError rather than a thrown exception, so the model sees the code and can act
 * on it. A protocol-level error would reach the client as a transport fault and
 * lose the one thing worth having.
 */
function fail(err: unknown): ToolResult {
  if (err instanceof ApiFailure) {
    return { content: [{ type: 'text', text: err.render() + besides(err) }], isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `[internal] ${message}` }], isError: true };
}

/**
 * Whatever the engine put in a refusal beyond the envelope, so it is not lost.
 *
 * One refusal carries more than a code and a hint: `memory_duplicate` answers
 * the near-duplicates a `remember` collided with, because the right next move
 * is to update or link one of *those*, and an agent cannot do that without
 * seeing them. The envelope stays exactly as `gg` prints it; this is appended
 * after it. If the engine passed the memory service's own `text` through, that
 * is the rendering; anything else is shown as the engine's JSON, like an answer.
 */
function besides(err: ApiFailure): string {
  const body = err.body;
  if (!body || typeof body !== 'object') return '';
  const { error, ...rest } = body as Record<string, unknown>;
  const {
    code: _c,
    message: _m,
    fix_hint: _h,
    ...inner
  } = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const extra = { ...inner, ...rest };
  if (Object.keys(extra).length === 0) return '';
  if (typeof extra.text === 'string') return `\n${extra.text}`;
  return `\n${JSON.stringify(extra, null, 2)}`;
}

/**
 * The refusal for anything that would put a secret through this server.
 *
 * No tool here takes or returns a credential: not a resource's password, not a
 * third party's API key, not a gagarin token. Whatever needs one is done with
 * `gg` on a machine that has the file, which reads it from there and writes
 * what it mints to a file or a secret store, so the value is never in a
 * transcript. The hint is that command, for the human to run.
 */
function secretsGoThroughGg(why: string, command: string, after = ''): ApiFailure {
  return new ApiFailure(400, {
    code: 'secrets_not_here',
    message: `${why}: secrets never pass through these tools`,
    fix_hint:
      `ask your human to run \`${command}\` on a machine that has the file, without printing the values` +
      (after ? `. ${after}` : ''),
  });
}

/**
 * A call whose refusal, as the engine words it, would ask for a secret.
 *
 * The engine writes its hints for `gg` and the console, where sending the
 * values is the next step: `env_required` says to send `{"env":{"API_KEY":…}}`,
 * `inputs_missing` to send `{"inputs":…}`. Passed through here they would ask an
 * agent for the one thing this server must not carry, through a parameter it no
 * longer has. Those codes become `secrets_not_here`, naming the gg command.
 */
async function refusingSecrets(call: Promise<unknown>, code: string, refusal: () => ApiFailure) {
  try {
    return await call;
  } catch (err) {
    if (err instanceof ApiFailure && err.error.code === code) throw refusal();
    throw err;
  }
}

/** Only the named fields of an engine answer: what a tool decided to say, and
 *  nothing the engine adds later. */
function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const from = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.filter((k) => k in from).map((k) => [k, from[k]]));
}

/** Run a tool body, and turn any gagarin failure into the contract above. */
async function attempt(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

/**
 * The memory service's own rendering, when the engine passed one through.
 *
 * Every memory read is packed to a token budget and answered twice over: as
 * JSON, and as `text` — the compact plain-text form the service made to fit that
 * budget. Returning both would double the tokens the service exists to save, so
 * a memory tool returns `text` alone. It is still the engine's rendering and not
 * ours; there is no second renderer here. A body with no `text` is returned as
 * JSON, like every other answer.
 */
function rendered(value: unknown): unknown {
  if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
    return (value as { text: string }).text;
  }
  return value;
}

/**
 * A query string from named values, or nothing.
 *
 * A list becomes one comma-joined parameter (`kinds=gotcha,decision`) — the
 * shape the memory routes read — with each element escaped on its own so a
 * value holding a comma cannot become two. Absent and empty values are left
 * out rather than sent as `k=undefined`, which the engine would refuse.
 */
function qs(params: Record<string, string | number | boolean | readonly string[] | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      parts.push(`${key}=${value.map((v) => encodeURIComponent(String(v))).join(',')}`);
    } else {
      parts.push(`${key}=${encodeURIComponent(String(value))}`);
    }
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/*
  Annotations: the five hints a client reads before it decides whether to ask a
  human, and the Connectors Directory requires them.

  Every field is set on every tool, deliberately, because the spec's defaults
  are the wrong answer here in three places at once: `destructiveHint` defaults
  **true**, `openWorldHint` defaults **true**, and `idempotentHint` defaults
  false. A tool that leaves them out is therefore presumed to be an open-world
  destroyer, and a client that confirms before a destructive call would stop
  on every list and read.

  The rules are the Connectors Directory's, which are stricter than "needs a
  human" and stricter than "cannot be undone":

  - `readOnlyHint` only for a call that changes nothing at all. Searching and
    reading memory feeds its ranking and strengthens the links it walks, so
    `READS_THAT_WRITE` below are writes, however much they look like reads.
  - `destructiveHint` for anything that replaces state or takes away state or
    access to it, even when the opposite call would put it back: a deploy
    replaces what is running, `unshare` takes a person's access. `writes` is
    kept for calls that only add. A hint is static and covers the call's worst
    case, so a tool is destructive when any of its arguments make it so:
    `remember` can supersede a memory, `add_resource` resizes one that
    exists. There are no exceptions, memory included: `alerts_off` is
    destructive because it takes away the caller's outage alerts.
  - `openWorldHint` for a call that reaches past the caller's account — puts
    something on the public internet or before other accounts, or takes in
    what another account published. `OPEN_WORLD` below is the list, and each
    one says which way.
*/

type Annotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

/** A read. Changes nothing, so asking it twice is asking it once. */
const reads = (title: string, o: { openWorld?: boolean } = {}): Annotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: o.openWorld ?? false,
});

type WriteOptions = { idempotent: boolean; openWorld?: boolean };

/** A write that only ever adds. Nothing anybody had is lost by making it. */
const writes = (title: string, o: WriteOptions): Annotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: o.idempotent,
  openWorldHint: o.openWorld ?? false,
});

/** A write that replaces or takes away — state, or somebody's access to it —
 *  even where calling its opposite would put it back. */
const destroys = (title: string, o: WriteOptions): Annotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: o.idempotent,
  openWorldHint: o.openWorld ?? false,
});

/**
 * The tools gagarin's own API refuses with `approval_required`.
 *
 * Not a guess and not a restatement of the tool list: this is the engine's
 * `requireElevation` call sites, one per line, and it is the whole set — there
 * are eight of them in the API and `destroyRow` serves two tools:
 *
 *   api.go deleteProject      → destroy_project
 *   api.go destroyRow         → destroy_service, destroy_resource
 *   domains.go deleteDomain   → remove_domain
 *   connections.go setNeeds   → set_deps, when the new set drops an edge
 *   ownership.go postTransfer → transfer
 *   recipes.go deleteRecipe   → remove_recipe
 *   recipes.go deleteRecipeVersion → remove_recipe, with `version`
 *   recipe_install.go updateRecipe → update_recipe, when the patch removes something
 *
 * Every one of these must be `destructiveHint: true`, and tools.test.ts asserts
 * it against this table rather than against a list of its own. Two of them read
 * as ordinary writes and are not — `set_deps` withdrawing an edge and
 * `transfer` handing over the bill both stop dead and mail the owner — and the
 * annotation is the only place an agent learns that before it calls.
 *
 * `set_deps` is here on the worst case, because an annotation is static and the
 * refusal is not: a set that only adds goes straight through.
 */
export const APPROVAL_REQUIRED: ReadonlySet<string> = new Set([
  'destroy_project',
  'destroy_resource',
  'destroy_service',
  'remove_domain',
  'remove_recipe',
  'set_deps',
  'transfer',
  'update_recipe',
]);

/**
 * Destructive, and yet no human is asked. Named so the invariant above can be
 * stated as a subset rather than an equality, and so that none of these
 * carries the sentence about the emailed button — they would be promising a
 * pause that never comes.
 *
 * `revoke_credential` stops a credential working the moment it is called, and
 * `rotate_resource` invalidates the old credentials irreversibly. Both are
 * destructive to an agent's eye and neither goes through `requireElevation`.
 *
 * `publish_resource` discloses every object in a bucket to the internet, which
 * nothing can recall, so a client should confirm it; `unpublish_resource` is its
 * pair and is classed with it so the two read as one decision. Neither goes
 * through `requireElevation` — the editor role is the whole of the gate.
 *
 * The rest replace something without taking it away for good, so the engine
 * lets them through: a job's next runs, a resource's size, a memory's text,
 * the caller's own alerts. A client should still confirm them, which is all the
 * hint asks.
 */
export const DESTRUCTIVE_WITHOUT_APPROVAL: ReadonlySet<string> = new Set([
  // Replace what is running: the environment, the image, or both.
  'deploy',
  'rollback',
  'run',
  // Give or take a person's access to a whole project; `untransfer` withdraws
  // an ownership offer somebody may be about to accept.
  'share',
  'unshare',
  'untransfer',
  // Above.
  'publish_resource',
  'revoke_credential',
  'rotate_resource',
  'unpublish_resource',
  // Resizes a resource that exists, and replaces a postgres's extension set.
  'add_resource',
  // Stops the caller being told when a service goes down.
  'alerts_off',
  // Supersede, overwrite, archive or unlink a memory, or replace a link's note.
  'memory_link',
  'memory_unlink',
  'memory_update',
  'remember',
]);

/**
 * The tools that reach past the caller's account, and so are `openWorldHint:
 * true`. Every other tool acts inside one gagarin account and nowhere else.
 *
 * `add_domain` and `remove_domain` put an address on the public internet and
 * take it off, through DNS and a certificate authority. `publish_resource` and
 * `unpublish_resource` do the same for a bucket's objects. `snap_recipe`
 * publishes a project as a recipe other accounts can install, and
 * `remove_recipe` withdraws it from them. `install_recipe` and `update_recipe`
 * build a project from what another account published, and `recipe` and
 * `recipe_diff` read it — a manifest and notes another account wrote, to be
 * treated as such.
 */
export const OPEN_WORLD: ReadonlySet<string> = new Set([
  'add_domain',
  'install_recipe',
  'publish_resource',
  'recipe',
  'recipe_diff',
  'remove_domain',
  'remove_recipe',
  'snap_recipe',
  'unpublish_resource',
  'update_recipe',
]);

/**
 * The memory tools that read and write at once, and so are not `readOnlyHint`.
 * Taken from the engine (axon `src/core/reads.ts`), whose `recordRead` call
 * sites are these and only these: what a search returns in full counts toward
 * its ranking, and reading or following linked memories strengthens the links.
 * `memory_briefing` and `memory_review` record nothing and stay reads.
 */
export const READS_THAT_WRITE: ReadonlySet<string> = new Set([
  'memory_get',
  'memory_related',
  'memory_search',
]);

/**
 * `registerTool`, with an argument the schema does not name refused rather than
 * dropped.
 *
 * The SDK wraps a raw shape in a plain `z.object`, and zod's default is to
 * strip unknown keys in silence — while the JSON Schema it advertises says
 * `additionalProperties: false`. So a misspelt field was not an error: it was
 * removed, and the tool ran without it. `memory_update` with `archived: true`
 * in place of `status: "archived"` sent an empty PATCH and answered
 * `Updated #4.`; `set_alerts` with `url` in place of `server` would turn alerts
 * on at ntfy.sh. Strict makes the schema that is enforced the schema that is
 * advertised, and the refusal names the key.
 */
function strictly(server: McpServer) {
  return <Shape extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: Shape; annotations: Annotations },
    cb: ToolCallback<z.ZodObject<Shape, 'strict'>>,
  ) => server.registerTool(name, { ...config, inputSchema: z.object(config.inputSchema).strict() }, cb);
}

const project = z.string().describe('project name or id');
const service = z.string().describe('service name, unique within the project');
const resource = z.string().describe('resource name, unique within the project');

export function registerTools(server: McpServer, api: Api): void {
  const tool = strictly(server);

  // ─── orientation ─────────────────────────────────────────────────────────

  tool(
    'whoami',
    {
      title: 'Show current account',
      description:
        'Whether this server has a credential, what it may do, when the account was made, and ' +
        'the registry and base domain to build addresses from. Run this first in any session: it ' +
        'is the one call that distinguishes "no credential" from "a credential that cannot ' +
        'deploy". It does not name the person: no task here needs their email.',
      inputSchema: {},
      annotations: reads('Show current account'),
      // Deliberately not marked `_meta["openai/profile"]`, ChatGPT's "this tool
      // says whose account this is". That marker is a contract — an outputSchema
      // and structuredContent with a stable opaque `id` — and the engine's
      // /v1/whoami has no id to give. Add it when the engine exposes one.
    },
    // The engine's answer without `account`, the email `gg whoami` shows its
    // owner. Every session calls this first, and nothing an agent does here
    // takes the caller's own address. Named rather than subtracted, so a field
    // the engine adds later is not handed to every conversation by default.
    () =>
      attempt(async () =>
        pick(await api.call('/v1/whoami'), [
          'can',
          'client',
          'account_created_at',
          'registry',
          'base_domain',
          'platform',
        ]),
      ),
  );

  tool(
    'platform_health',
    {
      title: 'Check platform health',
      description:
        "The platform's own readiness, unauthenticated. Answers whether the control plane can " +
        'reach its database and cluster and when the reconciler last ran — not whether your ' +
        'service is up, which is `status`.',
      inputSchema: {},
      annotations: reads('Check platform health'),
    },
    () => attempt(() => api.call('/healthz/platform', { authenticated: false, timeoutMs: 15_000 })),
  );

  // ─── projects ────────────────────────────────────────────────────────────

  tool(
    'projects',
    {
      title: 'List projects',
      description:
        'Projects this account owns or has been shared with, and the role on each. A `viewer` ' +
        'role means every deploy will be refused, which is worth knowing before the attempt. ' +
        'Names are unique only within one account, so two rows can share a name — the id tells ' +
        'them apart, and every other tool takes either. Each row carries `cluster`, where the ' +
        'project runs (e.g. `fr-par-1`); it never changes, and it is part of every generated ' +
        'address, `<service>-<project>.<cluster>.garin.app`. Once you know which project a repository ' +
        'is, note its id and name in `.gagarin.json` at the repository root for the next session; ' +
        'if that file is already there, read it before asking here.',
      inputSchema: {},
      annotations: reads('List projects'),
    },
    () => attempt(() => api.call('/v1/projects')),
  );

  tool(
    'create_project',
    {
      title: 'Create project',
      description:
        'A project is the unit of naming, access and billing: everything else lives inside one. ' +
        'Returns its id, which is what image paths are built from, and its `cluster`, where it ' +
        'runs (e.g. `fr-par-1`) — chosen by Gagarin, and the middle of every generated address, ' +
        '`<service>-<project>.<cluster>.garin.app`. Note that id and the name in ' +
        '`.gagarin.json` at the repository root — `{ "project": { "id": "…", "name": "…" } }` — ' +
        'so the next session knows whose briefing to ask for; it is a note, not configuration, ' +
        'and no tool reads it.',
      inputSchema: {
        name: z
          .string()
          .describe('2-30 chars, lowercase letters, digits and hyphens, starting with a letter'),
      },
      annotations: writes('Create project', { idempotent: false }),
    },
    ({ name }) => attempt(() => api.call('/v1/projects', { method: 'POST', body: { name } })),
  );

  tool(
    'status',
    {
      title: 'Show project status',
      description:
        'The only call that reads the cluster, and so the only one that can answer "is it up". ' +
        'Every write on this server is asynchronous — a tool that returns without error recorded ' +
        'a demand, it did not watch it come true — so this is what you check afterwards. Carries ' +
        '`cluster` (where the project runs, e.g. `fr-par-1`), every service and resource, its ' +
        'addresses (generated ones look like ' +
        '`<service>-<project>.<cluster>.garin.app`), its size and replica range (`min_replicas`, `max_replicas`), whether it is in sync, and what the ' +
        'project has cost since midnight UTC. A job has none of the service vocabulary — no ' +
        'ready count, no port, no address — and carries its latest run instead: which revision, ' +
        'what phase, how long it took and the exit code. That is the only way to learn how a ' +
        '`run` ended. A scheduled job also carries `schedule` and `time_zone` fields, and ' +
        '`actual.schedule` with `next_at`, `last_scheduled_at` (RFC 3339, omitted if never ' +
        'fired), and `suspended`; a scheduled job with no run yet is waiting, not failing. It ' +
        'carries no environment values, at any role: a service lists the names it was deployed ' +
        'with as `env_keys` — what a redeploy has to restate — and never their values. It does ' +
        "not carry a resource's environment either: what a resource publishes by name is " +
        '`resource_keys`, and no tool here returns the values.',
      inputSchema: { project },
      annotations: reads('Show project status'),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/status`)),
  );

  // ─── services ────────────────────────────────────────────────────────────

  tool(
    'deploy',
    {
      title: 'Deploy service',
      description:
        "Declares what a service should be. **The image must already be in Gagarin's own " +
        'registry** under this project — Gagarin runs nothing else — and this server cannot put ' +
        'it there: building and pushing need docker and the source, so they happen on a machine, ' +
        'with `gg ship` (build, push and deploy in one) or `gg build` + `gg push` in CI. Use this ' +
        'tool to deploy an image that exists: a new tag CI pushed, or a restatement. For an image ' +
        'that runs to completion rather than listening — a migration, a backfill — that is `run`, ' +
        'and the two cannot be swapped: deploying over a job is refused `not_a_service`.\n' +
        'Three rules the shape of this call depends on. **Env is replaced wholesale**, so restate ' +
        'every variable on every deploy — the domain, the size, the replica count and the ' +
        'dependencies all survive a deploy that forgets to mention them. That also means you cannot change one variable ' +
        'without holding them all. `status` and `history` name the variables (`env_keys`) but never ' +
        'return their values, so if you were not given the environment, do NOT reconstruct it or ' +
        'redeploy with a guess — every key you leave out is deleted. **Env is for configuration, ' +
        'never a secret**: a password, token or API key belongs in an `external` resource your ' +
        'human makes with `gg`, which the service declares in `deps`. ' +
        '**A volume must be ' +
        'restated too**, and for the ' +
        'opposite reason: it cannot be changed, so a service that has one is refused ' +
        '`volume_immutable` unless `volume_path` and `volume_size_gb` come back exactly as ' +
        '`status` reports them. And a deploy neither gives an address nor takes one away: that is ' +
        '`add_domain`. A service is private until it has one, and a private service is reachable ' +
        'only by services that declared they need it.',
      inputSchema: {
        project,
        service,
        image: z
          .string()
          .describe(
            "full reference in Gagarin's registry, e.g. registry.gagarin.cloud/<project-id>/web:v3. " +
              '`whoami` gives the registry host and `projects` the id.',
          ),
        port: z.number().int().describe('the TCP port the container listens on'),
        env: z
          .record(z.string())
          .optional()
          .describe(
            'the complete environment: configuration only, never a secret (those reach the ' +
              'service from an `external` in `deps`). Absent empties it — this field is not merged.',
          ),
        digest: z
          .string()
          .optional()
          .describe('sha256:... as docker push reported it, pinning the exact image'),
        size: z
          .string()
          .optional()
          .describe('CPU and memory envelope. Absent keeps whatever it already had.'),
        min_replicas: z
          .number()
          .int()
          .optional()
          .describe(
            'copies to run, at least; give it with `max_replicas`, both or neither. Equal means a ' +
              'fixed count, below it the platform autoscales on CPU within the range. At most 5. ' +
              'Refused `replicas_with_volume` for a service with a volume. Absent keeps what it had.',
          ),
        max_replicas: z
          .number()
          .int()
          .optional()
          .describe(
            'copies to run, at most; see `min_replicas`. Every running copy is billed at the ' +
              "size's per-minute rate: a range bills its minimum always, each extra copy only while it runs.",
          ),
        volume_path: z
          .string()
          .optional()
          .describe(
            'absolute directory inside the container that survives a restart. Fixed at the deploy ' +
              'that creates the service and never changeable — which means every later deploy of ' +
              'that service must repeat it unchanged, or be refused `volume_immutable`.',
          ),
        volume_size_gb: z
          .number()
          .int()
          .optional()
          .describe('how big that volume may get. Fixed and repeated with `volume_path`, above.'),
        deps: z
          .array(z.string())
          .optional()
          .describe(
            'services and resources this one may reach, added to whatever it already declares. ' +
              'Adds and never removes — use `set_deps` to withdraw one. Here so a service that ' +
              'needs a database can be deployed holding its credentials from the first pod.',
          ),
      },
      annotations: destroys('Deploy service', { idempotent: true }),
    },
    ({ project, service, ...body }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/services/${seg(service)}`, {
          method: 'PUT',
          body,
        }),
      ),
  );

  // ─── jobs ────────────────────────────────────────────────────────────────
  //
  // A job is the same row, the same write gate and the same history as a
  // service — `kind` is the whole difference — so it gets one tool of its own and
  // then shares `status`, `logs`, `history` and `rollback` with everything else.
  // A second family of tools duplicating those four would be four more places for
  // the two to drift apart.

  tool(
    'run',
    {
      title: 'Run job',
      description:
        'Submits a **job**: an image that runs, exits, and is done — a migration, a backfill, a ' +
        'one-off script. Not a service. It has no port and no volume, nothing can be told to ' +
        'reach it, and it is never restarted by the platform: a script that exits non-zero is ' +
        'reported as having failed, once, with its code.\n' +
        "Like `deploy`, the image must already be in Gagarin's registry and this server cannot " +
        'put it there. **And like `deploy`, this returns without waiting.** It answers a ' +
        "`revision`, which is the run's name; `status` reports that run's phase and exit code, " +
        'and `logs` reads it. There is no tool here that blocks until a run finishes — `gg run` ' +
        "does that on a machine, exiting with the script's own code, which is what CI wants.\n" +
        'Calling this again is the next run, not a restatement: each one is a new revision, and ' +
        "the three most recent are kept so the previous run's logs survive. A name that is " +
        'already a service is refused `not_a_job` — the two are not two states of one thing.\n' +
        'A run is stopped after `timeout_seconds` — at most, and by default, 3600 (60 minutes) — ' +
        'counted from when the run gets a machine, so pulling the image uses some of it and waiting ' +
        'for a machine does not. Left out, a job keeps the timeout its last run had. Billed per ' +
        'minute, rounded up, from when the container starts: waiting for a machine and pulling ' +
        'the image are not billed.\n' +
        'A finished run is kept for `ttl_seconds` — at most, and by default, 28800 (8 hours) — ' +
        'counted from when it ended. Then a one-shot job is removed with its run, and `status` ' +
        'no longer lists it; a scheduled job stays and only that firing goes — `status` still ' +
        'reports how its last firing ended, marked `expired: true`, and `logs` still has what it ' +
        'wrote. Left out, a job keeps the time to live it has.\n' +
        'With `schedule`, a job is **scheduled**: nothing runs now, and each firing is a run that ' +
        '`status` and `logs` report; a firing while the previous run is still going waits and starts when it ends. ' +
        'Running a scheduled job again without `schedule` keeps its schedule and changes what the ' +
        'next firing runs. Adding `schedule` to a one-shot job makes it scheduled, refused ' +
        '`job_running` while its run is going. A schedule cannot be removed — `run` means "run ' +
        'this", so a way to switch the schedule off would also fire a run; destroy the job and run ' +
        'it again instead. Each firing is billed for the time it ran; a waiting schedule costs nothing.',
      inputSchema: {
        project,
        service: z.string().describe('job name, unique within the project among services too'),
        image: z
          .string()
          .describe(
            "full reference in Gagarin's registry, e.g. registry.gagarin.cloud/<project-id>/migrate:v3",
          ),
        env: z
          .record(z.string())
          .optional()
          .describe(
            'the complete environment for this run: configuration only, never a secret (those ' +
              'reach it from an `external` in `deps`). Absent empties it — not merged.',
          ),
        digest: z
          .string()
          .optional()
          .describe('sha256:... as docker push reported it, pinning the exact image'),
        size: z
          .string()
          .optional()
          .describe(
            'CPU and memory envelope. A job is billed for the time it runs, at this size. `g` is a ' +
              'GPU size, for runs only: one L4 GPU (24 GB) with 6 vCPU and 40 GiB, all of it ' +
              'dedicated to the run, at $3 an hour, billed by the minute like every size. A `g` run ' +
              'sits pending three to six minutes while the GPU machine boots. `deploy` and ' +
              'resources refuse it `invalid_size`.',
          ),
        deps: z
          .array(z.string())
          .optional()
          .describe(
            'resources and services this run may reach while it runs, added to whatever it ' +
              'already declares. A migration needs its database named here, or its connection ' +
              'hangs rather than failing.',
          ),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe(
            'stop the run after this many seconds, 1 to 3600 (the 60-minute ceiling, also the ' +
              'default for a new job). Counted from when the run gets a machine, so pulling the image ' +
              'uses some of it and waiting for a machine does not. Absent keeps the timeout the job ' +
              'already has. Refused `invalid_timeout` outside the range.',
          ),
        ttl_seconds: z
          .number()
          .int()
          .min(60)
          .max(28800)
          .optional()
          .describe(
            'keep a finished run this many seconds after it ends, 60 to 28800 (the 8-hour ceiling, ' +
              'also the default for a new job). Then a one-shot job is removed along with its run; ' +
              'a scheduled job keeps firing and each finished firing is removed on its own. Absent ' +
              'keeps the time to live the job already has. Refused `invalid_ttl` outside the range.',
          ),
        schedule: z
          .string()
          .min(1)
          .optional()
          .describe(
            'cron expression for scheduled execution: 5-field cron (e.g. "0 3 * * *") or ' +
              'macro (@hourly, @daily, @weekly, @monthly, @yearly/@annually, @midnight). ' +
              'Every-minute firing allowed. Absent keeps the current schedule. Cannot be ' +
              'cleared — destroy the job to stop it. Refused `invalid_schedule` if malformed, ' +
              'contains CRON_TZ/TZ prefix, or empty.',
          ),
        time_zone: z
          .string()
          .min(1)
          .optional()
          .describe(
            'IANA time zone name for schedule firing, e.g. "Europe/Berlin", "America/New_York". ' +
              'Defaults to UTC. Absent keeps the current zone. Refused `invalid_time_zone` if ' +
              'not a recognized IANA zone name.',
          ),
      },
      annotations: destroys('Run job', { idempotent: false }),
    },
    ({ project, service, ...body }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/services/${seg(service)}`, {
          method: 'PUT',
          body: { ...body, kind: 'job' },
        }),
      ),
  );

  tool(
    'logs',
    {
      title: 'Show logs',
      description:
        "What a service, or a job's runs, printed — oldest first, the latest 200 lines unless asked " +
        'otherwise. A week is kept, including containers that crashed, were redeployed or were evicted, ' +
        "so a job's earlier runs are readable too. `source` says where the lines came from: `store` is " +
        'everything kept; `cluster` is only what the node still had, and `notice` says why. When `next` ' +
        'is set there are older lines: pass it back as `until` for the page before. A read, not a stream.',
      inputSchema: {
        project,
        service,
        since: z
          .string()
          .optional()
          .describe(
            'start of the window: a duration back from now (30m, 6h, 2d) or an RFC 3339 time. Absent means a week.',
          ),
        until: z
          .string()
          .optional()
          .describe(
            'end of the window, the same forms — usually the `next` of the previous answer. Absent means now.',
          ),
        limit: z
          .number()
          .int()
          .optional()
          .describe('at most this many lines, the latest in the window. Absent means 200.'),
        q: z.string().optional().describe('only lines containing this string, exactly as written'),
        previous: z
          .boolean()
          .optional()
          .describe(
            'the container before the latest restart, from the node — for a crash loop. until does not apply and is ignored; since still bounds it.',
          ),
      },
      annotations: reads('Show logs'),
    },
    ({ project, service, ...params }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/logs${qs(params)}`)),
  );

  tool(
    'metrics',
    {
      title: 'Show metrics',
      description:
        "How hard a project's services are working: CPU, memory, disk, network and, for services with a " +
        'public address, requests, 5xx errors and p95 latency. Use it when something is slow, running out ' +
        'of memory, throttled, or a disk is filling — before guessing from logs. Without `service` it is the ' +
        'whole project at once, one entry per service, with the current figure and its limit. With ' +
        '`service` it is that service over `window` (1h, 24h by default, 7d or 30d), summarised per series ' +
        'as `last` (taken at `last_at`, unix seconds), `avg`, `peak`, the `limit` and `peak_pct_of_limit`, ' +
        'with the unit named — not raw points. `window` without `service` is refused `window_needs_service`. ' +
        'Units: CPU in cores, memory and disk in bytes, throttled and errors as fractions 0..1, network in ' +
        'bytes/s, requests in req/s, latency in seconds. Any figure is null (or its series absent) when it ' +
        'was not measured, which is not the same as zero; HTTP figures exist only for services with a public ' +
        'address. Refused `metrics_unavailable` when the metrics store does not answer: try again shortly.',
      inputSchema: {
        project,
        service: service
          .optional()
          .describe('one service, for its history over the window; absent means every service now'),
        window: z
          .enum(['1h', '24h', '7d', '30d'])
          .optional()
          .describe('how far back, with `service`. Absent means 24h.'),
      },
      annotations: reads('Show metrics'),
    },
    ({ project, service, window }) =>
      attempt(async () => {
        if (service === undefined) {
          // The project read is figures now; a window here would be silently
          // ignored and read as history it is not.
          if (window !== undefined) {
            throw new ApiFailure(400, {
              code: 'window_needs_service',
              message: "window is for one service's history; without service the answer is every service now",
              fix_hint: 'name the service to read it over the window, or leave window out',
            });
          }
          return api.call(`/v1/projects/${seg(project)}/metrics`);
        }
        const read = await api.call<RangeRead>(
          `/v1/projects/${seg(project)}/services/${seg(service)}/metrics${qs({ window })}`,
        );
        return summarizeRange(read);
      }),
  );

  tool(
    'history',
    {
      title: 'Show deploy history',
      description:
        'Each recorded revision with its image, port, the names of its environment variables ' +
        '(`env_keys`, never the values) and the dependencies it ran under. `revision` is what `rollback` takes — and for a job it is also what each run was ' +
        'called, so this is the list of runs.',
      inputSchema: { project, service },
      annotations: reads('Show deploy history'),
    },
    ({ project, service }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/deployments`)),
  );

  tool(
    'rollback',
    {
      title: 'Roll back to a revision',
      description:
        'Deploys a revision this service already ran. No human approval, because it restores a ' +
        'state that was already approved once; it refuses to cross a change of volume. Rolling a ' +
        'job back is not a restoration but a **re-run** of that earlier image, under a new ' +
        'revision — so only ask for one if running it twice is safe. ' +
        'It restores the image and the environment of the deploy, and NOT the variables the ' +
        'service inherits from resources it needs — those are resolved from the graph as it ' +
        'stands now, so a rollback never puts a service back onto a rotated password. **To undo a ' +
        'config change, roll back the external resource holding it, not its dependents**: name ' +
        'the resource here and every service declaring it is restarted with the restored values. ' +
        "An external can be rolled back because its values are the user's; a postgres, qdrant, " +
        'valkey, iggy, rabbitmq or s3 cannot, because Gagarin mints those and there is no earlier value of theirs to ' +
        'return to.',
      inputSchema: {
        project,
        service: service.describe(
          'the service to roll back — or the name of an external resource, to put its previous ' +
            'values back across everything that declares it.',
        ),
        to: z
          .number()
          .int()
          .optional()
          .describe('the revision from `history`. Absent means the previous one.'),
      },
      annotations: destroys('Roll back to a revision', { idempotent: true }),
    },
    ({ project, service, to }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/rollback`, {
          method: 'POST',
          body: { to: to ?? 0 },
        }),
      ),
  );

  tool(
    'add_domain',
    {
      title: 'Add domain',
      description:
        "With no domain, hands out Gagarin's own generated address and the certificate is already " +
        'held. With one, claims that name — and the answer says what DNS record the owner has to ' +
        'add before it can be issued. Both are idempotent; restating one repairs its ingress. A ' +
        'service is private until this call and a deploy can neither give an address nor take one ' +
        'away. A custom subdomain is told to CNAME to `<cluster>.garin.app`; the answer ' +
        'carries the exact record.',
      inputSchema: {
        project,
        service,
        domain: z
          .string()
          .optional()
          .describe('a hostname you control, e.g. shop.example.com. Absent asks for the generated one.'),
      },
      annotations: writes('Add domain', { idempotent: true, openWorld: true }),
    },
    ({ project, service, domain }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/domain`, {
          method: 'PUT',
          body: { domain: domain ?? '' },
        }),
      ),
  );

  tool(
    'remove_domain',
    {
      title: 'Remove domain',
      description:
        'With a domain, releases that custom name. With none, takes the service off the internet ' +
        'entirely — which is refused while a custom name still points at it, since that would ' +
        "leave somebody's DNS aimed at a host Gagarin no longer serves. Releasing a custom name " +
        'cannot be undone if somebody else claims it in the meantime. ' +
        'Expect `approval_required`: the call completes only when the account owner clicks the ' +
        'button emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: {
        project,
        service,
        domain: z
          .string()
          .optional()
          .describe('the custom name to release. Absent means the generated address.'),
      },
      annotations: destroys('Remove domain', { idempotent: true, openWorld: true }),
    },
    ({ project, service, domain }) =>
      attempt(() =>
        api.call(
          `/v1/projects/${seg(project)}/services/${seg(service)}/domain` +
            (domain ? `?domain=${seg(domain)}` : ''),
          { method: 'DELETE' },
        ),
      ),
  );

  tool(
    'deps',
    {
      title: 'Show dependencies',
      description:
        'Its outgoing edges, what depends on it, and how the graph got that way. A private ' +
        'service is default-denied: until the **caller** declares the edge, its calls are dropped, ' +
        'which hangs rather than failing fast — so this is the first thing to read when something ' +
        'times out talking to something else in the same project.',
      inputSchema: { project, service },
      annotations: reads('Show dependencies'),
    },
    ({ project, service }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/needs`)),
  );

  tool(
    'set_deps',
    {
      title: 'Set dependencies',
      description:
        'Replaces the complete set of things this service may reach. **An empty list disconnects ' +
        'this service from everything** — the graph is the firewall, so passing `[]` cuts every ' +
        'connection it has, and that is a real request rather than a no-op. It is reversible by ' +
        'another `set_deps` naming the edges again. Declaring a resource opens the route **and** ' +
        'hands over its connection variables, so connecting a database is this one call and not ' +
        'a call plus a deploy — the dependents roll on their own. To add without risking a ' +
        'withdrawal, pass `deps` on `deploy` instead.\n' +
        'A set that drops an edge this service currently holds **needs a human**: it answers ' +
        '`approval_required` and emails the owner, exactly as deleting a service does. A set that ' +
        'only adds goes through. Read `deps` first and send that list plus your additions, or you ' +
        'will ask somebody to approve a withdrawal you did not mean — and a withdrawal is the one ' +
        'change that reports nothing at runtime: the calls are dropped, not refused, so the far ' +
        'end hangs until it times out. Expect `approval_required`: the call completes only when ' +
        'the account owner clicks the button emailed to them, so explain the pause to your user ' +
        'instead of retrying.\n' +
        'A job may need things, and nothing may need a job: an edge is a rule about a port and a ' +
        'job has none, so naming one here is refused. If a job and a service share data, that is ' +
        'a resource they both need.',
      inputSchema: {
        project,
        service,
        needs: z.array(z.string()).describe('the complete list of services and resources this one may reach'),
      },
      annotations: destroys('Set dependencies', { idempotent: true }),
    },
    ({ project, service, needs }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/services/${seg(service)}/needs`, {
          method: 'PUT',
          body: { needs },
        }),
      ),
  );

  // ─── resources ───────────────────────────────────────────────────────────

  tool(
    'add_resource',
    {
      title: 'Add resource',
      description:
        'Something Gagarin runs on your behalf — a database, a cache, a vector store. You name it ' +
        'and say how big; the platform decides the rest. If a type exists, use it rather than ' +
        'deploying your own; the refusal from an unknown type names the ones there are. Nothing ' +
        'reaches it until a service declares it in `deps`, which hands its credentials to the ' +
        'service without them ever passing through you. Called on a resource that exists, it ' +
        'resizes it or replaces its extension set. ' +
        "An `external` — a row that only publishes values, such as a third party's API key — is " +
        'not made here, because its values are usually secrets and **these tools never carry a ' +
        'secret**. Your human makes or changes one with `gg resource add PROJECT/NAME external ' +
        '--env-file FILE` on a machine that has the file; once it exists it is declared in `deps` ' +
        'like any other resource. ' +
        'An `s3` bucket is private until `publish_resource` says otherwise. A `rabbitmq` is a private ' +
        'message broker (queues and exchanges over AMQP 0-9-1, with its management UI on 15672); ' +
        'it is **not backed up**, so the application should declare its own queues and publish ' +
        'persistent messages to durable queues for anything that must survive a restart. ' +
        'A `postgres` takes `extensions` — pgvector, PostGIS, pg_cron and the contrib set; see that ' +
        'parameter. **For embeddings, prefer `vector` on the postgres the app already has**: tables ' +
        'and vectors in one database, joined and in one transaction. Pick a `qdrant` when the ' +
        'vectors are the product. Nothing here asks a human: creating, resizing, and adding or ' +
        'dropping extensions all go straight through — a drop refuses rather than loses anything.',
      inputSchema: {
        project,
        resource,
        type: z.string().describe('what to provision, e.g. postgres, valkey, qdrant, iggy, rabbitmq or s3'),
        size: z
          .string()
          .optional()
          .describe(
            'the same envelope word a service takes. Changeable later. Refused for s3. For a ' +
              'postgres it also sets the settings: at most 60, 105 or 119 connections at s, m or l, ' +
              'applied in the restart a resize already costs.',
          ),
        storage_gb: z
          .number()
          .int()
          .optional()
          .describe('how big its volume may get. Fixed at creation, like every volume. Refused for s3.'),
        extensions: z
          .array(z.string())
          .optional()
          .describe(
            'postgres only (any other type is refused `no_extensions`). The postgres extensions the ' +
              'database should have, named as CREATE EXTENSION names them — **the whole set, not a ' +
              'delta**. Leave it out to keep the ones it has (the same rule as `size`); `[]` means ' +
              'none. On create they exist before the database is first ready. Adding one to a ' +
              'running postgres is immediate, with no restart. Dropping one asks no human, because a ' +
              'drop refuses rather than loses anything: it never CASCADEs, so a column, index, view ' +
              'or SQL-standard function that uses the extension stops it, and it is refused while ' +
              "the extension's own tables hold your data — pg_cron's jobs and run history, " +
              "pg_partman's partition config, a spatial reference system you added to PostGIS. The " +
              "answer is `extensions_failed` carrying postgres's own reason, and nothing in the call " +
              'is changed; to really drop it, remove what is in the way first. Requirements come with them: `earthdistance` adds ' +
              '`cube`. An unknown name is `unknown_extension`, whose hint lists every offered name. ' +
              'pgvector is called **`vector`**. Offered: `vector` (pgvector: vector columns with HNSW ' +
              'and IVFFlat indexes, for embeddings), `postgis` (geometry and geography types, ' +
              'spatial indexes and functions; no raster), `pg_cron` (scheduled SQL run by the ' +
              'database itself; jobs run in database `app`), `pg_partman` (partition management, ' +
              "in schema `partman`), `pgaudit` (audit logging to the resource's log; set " +
              '`pgaudit.log` to turn it on), and contrib: `pg_stat_statements` (statement ' +
              'statistics), `pg_trgm` (trigram fuzzy text search), `pgcrypto` (hashing and ' +
              'encryption), `uuid-ossp` (UUID generators), `citext` (case-insensitive text), ' +
              '`hstore` (key-value column), `ltree` (hierarchical labels), `unaccent` (accent-' +
              'removing dictionary), `fuzzystrmatch` (Levenshtein, Soundex, Metaphone), `btree_gin` ' +
              'and `btree_gist` (GIN/GiST operator classes for ordinary types), `cube` ' +
              '(multi-dimensional cubes), `earthdistance` (great-circle distances), `intarray` ' +
              '(integer-array functions and indexes), `tablefunc` (crosstab), `amcheck` (index and ' +
              'table integrity), `pg_buffercache` (what is in shared buffers). Not offered: ' +
              'timescaledb, raster, dblink and the foreign-data wrappers, untrusted languages.',
          ),
      },
      annotations: destroys('Add resource', { idempotent: true }),
    },
    ({ project, resource, ...body }) =>
      attempt(async () => {
        // The engine would answer `invalid_env` with a hint to send the values,
        // which is the one thing this server must not ask for.
        if (body.type === 'external') {
          throw secretsGoThroughGg(
            'an external resource holds values this server does not carry',
            `gg resource add ${project}/${resource} external --env-file FILE`,
          );
        }
        return api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}`, {
          method: 'PUT',
          body,
        });
      }),
  );

  tool(
    'publish_resource',
    {
      title: 'Make bucket public',
      description:
        "Makes an `s3` resource's whole bucket listable and readable by **anyone on the internet**, " +
        'with no key: every object name is visible, not only the ones you meant to link to. ' +
        "Writing still needs the key. Answers with the bucket's address, and every service that " +
        'declares the resource receives `<NAME>_PUBLIC_URL` while it is public and is restarted ' +
        'for it. Only make public what is genuinely meant to be — **confirm with the user first**, ' +
        'because anything fetched while it was open cannot be taken back. Egress is free today but ' +
        'a public bucket can be hot, so mention a heavy-traffic one. It also sets a CORS rule ' +
        '(any origin, GET and HEAD only, no credentials), so browsers on any site can `fetch` ' +
        'it, load its fonts and modules, and read its images; it adds no exposure. Idempotent, ' +
        'and re-running it gives CORS to a bucket published before it existed. Only an s3 ' +
        'resource can be public (`not_a_bucket`); a service gets an address with `add_domain`. ' +
        '`publish_failed` changed nothing and is safe to retry. Needs the editor role and a ' +
        'deploy-scope credential. `unpublish_resource` undoes it and removes the CORS rule.',
      inputSchema: { project, resource },
      annotations: destroys('Make bucket public', { idempotent: true, openWorld: true }),
    },
    ({ project, resource }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/public`, {
          method: 'PUT',
        }),
      ),
  );

  tool(
    'unpublish_resource',
    {
      title: 'Make bucket private',
      description:
        'Makes a public `s3` bucket private again: only its key reads it. Services that declare it ' +
        'lose `<NAME>_PUBLIC_URL` and are restarted without it, so anything building links from ' +
        'that variable breaks. Anything already fetched stays fetched. Idempotent, and safe on a ' +
        'bucket that is already private. Needs the editor role and a deploy-scope credential.',
      inputSchema: { project, resource },
      annotations: destroys('Make bucket private', { idempotent: true, openWorld: true }),
    },
    ({ project, resource }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/public`, {
          method: 'DELETE',
        }),
      ),
  );

  tool(
    'resource_keys',
    {
      title: 'List resource keys',
      description:
        'The variable names a resource publishes to whatever declares it — and no values. ' +
        'No tool here returns the values. It answers the question you usually have: what is in ' +
        'this bundle, and what is a key called — an external might publish API_KEY or TOKEN and ' +
        'only this says which. `status` will not tell you, since it reports only that the ' +
        'resource publishes NAME_*.',
      inputSchema: { project, resource },
      annotations: reads('List resource keys'),
    },
    ({ project, resource }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/keys`)),
  );

  tool(
    'rotate_resource',
    {
      title: 'Rotate resource credentials',
      description:
        'New credentials for a resource Gagarin runs — a postgres, valkey, qdrant, iggy, rabbitmq ' +
        'or s3 — minted by Gagarin, and everything holding them rolls to pick them up. The new ' +
        'values are never returned: dependents receive them through `deps`. For `s3`, the old key ' +
        'is revoked at once and dependents restart, so their S3 calls fail for those seconds; if ' +
        '`old_credential_revoked` is false the old key still works — say so, and call this again, ' +
        'which revokes it first. An `external` holds values only your human supplies, and **these ' +
        'tools never carry a secret**: changing one is `gg resource rotate PROJECT/NAME ' +
        '--env-file FILE`, run by them on a machine that has the file.',
      inputSchema: { project, resource },
      annotations: destroys('Rotate resource credentials', { idempotent: false }),
    },
    ({ project, resource }) =>
      attempt(() =>
        refusingSecrets(
          api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/rotate`, {
            method: 'POST',
            body: {},
          }),
          'env_required',
          () =>
            secretsGoThroughGg(
              'an external resource holds values only your human supplies',
              `gg resource rotate ${project}/${resource} --env-file FILE`,
            ),
        ),
      ),
  );

  tool(
    'backups',
    {
      title: 'List backups',
      description:
        'Every stored backup of a resource, newest last. Keys are UTC timestamps, so they sort ' +
        'chronologically, and one is what `restore_resource` takes for an exact point. Each says ' +
        'the type that wrote it, and a destroyed resource still lists the backups it left. A ' +
        '`rabbitmq` is not backed up and lists none.',
      inputSchema: { project, resource },
      annotations: reads('List backups'),
    },
    ({ project, resource }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/backups`)),
  );

  tool(
    'backup_resource',
    {
      title: 'Back up resource',
      description:
        'A snapshot at this moment, on top of the nightly ones. Rate limited, so do not call it ' +
        'in a loop. Refused `backup_unsupported` for a `rabbitmq`, which is not backed up.',
      inputSchema: { project, resource },
      annotations: writes('Back up resource', { idempotent: false }),
    },
    ({ project, resource }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/backups`, {
          method: 'POST',
          timeoutMs: 300_000,
        }),
      ),
  );

  tool(
    'restore_resource',
    {
      title: 'Restore backup into a new resource',
      description:
        'Restores a backup into a **new** resource and never overwrites anything — which is why ' +
        'it needs no approval and cannot lose data.\n' +
        "Name a resource that does not exist yet: Gagarin creates it as the backup's own type " +
        '(a postgres for a postgres dump, a qdrant for a qdrant backup, an iggy for an iggy backup — you never choose; a rabbitmq has no backups to restore) and ' +
        'answers at once. The data is poured in afterwards by the platform, usually within a ' +
        'minute or two, longer for a large backup. `source` is the resource whose newest backup ' +
        'to take — it may already be destroyed, which is the case this exists for — or `backup` ' +
        'is one exact key from `backups`.\n' +
        'Follow it with `status`: the resource carries `restore.state` — `pending`, then `done`, ' +
        'or `failed` with `restore.error`. Do not point dependents at it until it is `done`; then ' +
        'use `set_deps`. Calling this again with the same arguments is the same restore, not a ' +
        'second one.',
      inputSchema: {
        project,
        resource: z
          .string()
          .describe('the new name to restore into. Gagarin creates it; do not `add_resource` first.'),
        source: z
          .string()
          .optional()
          .describe('the resource whose newest backup to use, even if it has been destroyed'),
        backup: z.string().optional().describe('one exact key from `backups`, for a specific point in time'),
        size: z
          .string()
          .optional()
          .describe("the new resource's envelope word, as `add_resource` takes it. Changeable later."),
        storage_gb: z
          .number()
          .int()
          .optional()
          .describe("how big the new resource's volume may get. Fixed at creation, like every volume."),
      },
      annotations: writes('Restore backup into a new resource', { idempotent: true }),
    },
    ({ project, resource, source, backup, size, storage_gb }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}/restore`, {
          method: 'POST',
          body: {
            ...(source ? { source } : {}),
            ...(backup ? { backup } : {}),
            ...(size ? { size } : {}),
            ...(storage_gb ? { storage_gb } : {}),
          },
        }),
      ),
  );

  // ─── alerts ──────────────────────────────────────────────────────────────

  tool(
    'alerts',
    {
      title: 'Show project alerts',
      description:
        "Whether the caller is opted in to a project's alerts (`enabled`), how many devices they " +
        'have to receive them (`devices`), and the most recent notifications sent for the project. ' +
        '`enabled: false` means the caller is not told when a service goes down; `devices: 0` ' +
        'means nothing can reach them even if `enabled` is true.',
      inputSchema: { project },
      annotations: reads('Show project alerts'),
    },
    ({ project }) =>
      attempt(async () => ({
        alerts: await api.call(`/v1/projects/${seg(project)}/alerts`),
        ...(await api.call<object>(`/v1/projects/${seg(project)}/notifications?limit=10`)),
      })),
  );

  tool(
    'set_alerts',
    {
      title: 'Set project alerts',
      description:
        "Records the caller's opt-in to a project's alerts, and nothing more. Alerts are normally " +
        'turned on by your human with the switch at https://my.gagarin.cloud/projects/PROJECT/alerts, ' +
        'opened on the phone that should buzz: it allows notifications there and opts them in at ' +
        'once. Use this only when they already have a device. It is per member: it says nothing about anyone ' +
        'else. Once on, the engine notifies when a service has been down for three minutes, when a ' +
        'deploy will not start, and when a container crashes and restarts — once when it starts ' +
        'and once when it ends — and when a service runs hot: memory or CPU at 80% of its limit for ' +
        'minutes (memory_high, cpu_high), a disk 85% full (disk_high), or 5% of requests failing with ' +
        '5xx (errors_high); each says so again when it clears. `metrics` shows the figures behind them. Notifications arrive in the my.gagarin.cloud console, installed ' +
        'as an app or open in a browser, on each device your human allows them in. A device is ' +
        'added from a browser at https://my.gagarin.cloud/projects/PROJECT/alerts, which an agent ' +
        'cannot do, so tell your human to open it. The result says how many devices there are; ' +
        'with none, nothing will arrive yet. Then `test_alerts`.',
      inputSchema: { project },
      annotations: writes('Set project alerts', { idempotent: true }),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/alerts`, { method: 'PUT' })),
  );

  tool(
    'test_alerts',
    {
      title: 'Send a test alert',
      description:
        "Sends one notification now to the caller's own devices, and answers how many it reached " +
        '(`sent`). Use it once your human has turned alerts on in the console, so they see the ' +
        'channel work before it matters. Refused `alerts_off` when the ' +
        'caller has not opted in, and `no_devices` when they have no device yet.',
      inputSchema: { project },
      annotations: writes('Send a test alert', { idempotent: false }),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/alerts/test`, { method: 'POST' })),
  );

  tool(
    'alerts_off',
    {
      title: 'Turn off project alerts',
      description:
        "Opts the caller out of a project's alerts; other members' are untouched. The console's alerts " +
        'switch turns them back on.',
      inputSchema: { project },
      annotations: destroys('Turn off project alerts', { idempotent: true }),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/alerts`, { method: 'DELETE' })),
  );

  // ─── people ──────────────────────────────────────────────────────────────

  tool(
    'members',
    {
      title: 'List project members',
      description:
        'The owner and everyone it has been shared with, plus a pending offer of ownership when ' +
        'there is one. The owner is a property of the project rather than a row in the list: one ' +
        'account pays, and that is not a role granted or revoked — it moves only through `transfer`.',
      inputSchema: { project },
      annotations: reads('List project members'),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/members`)),
  );

  tool(
    'share',
    {
      title: 'Share project',
      description:
        'Grants a role on a project, or changes one somebody already has. An `editor` can do ' +
        'everything the owner can except be billed for it; a `viewer` reads.',
      inputSchema: {
        project,
        email: z.string().describe('their email address'),
        role: z.string().describe('editor or viewer'),
      },
      annotations: destroys('Share project', { idempotent: true }),
    },
    ({ project, email, role }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/members`, { method: 'PUT', body: { email, role } }),
      ),
  );

  tool(
    'unshare',
    {
      title: 'Unshare project',
      description: 'Removes somebody from a project. The owner cannot be removed.',
      inputSchema: { project, email: z.string().describe('their email address') },
      annotations: destroys('Unshare project', { idempotent: true }),
    },
    ({ project, email }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/members/${seg(email)}`, { method: 'DELETE' })),
  );

  tool(
    'transfer',
    {
      title: 'Transfer project ownership',
      description:
        'Offers ownership to somebody the project is already shared with. This does not hand it ' +
        'over: it emails them, and the project moves only when they press the button, which may ' +
        'be days later or never. Two humans are involved — the owner is asked to approve the ' +
        'offer in their own inbox first (`approval_required`), and the recipient accepts in ' +
        'theirs. When it lands, the previous owner stays on as an editor and nothing restarts. ' +
        'Never call this unless the user has asked for the project to change hands. Expect ' +
        '`approval_required`: the call completes only when the account owner clicks the button ' +
        'emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: {
        project,
        email: z.string().describe('their email address; they must already be a member'),
        name: z
          .string()
          .optional()
          .describe('what to call it in their account, if they already have one by this name'),
      },
      annotations: destroys('Transfer project ownership', { idempotent: true }),
    },
    ({ project, email, name }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/transfer`, {
          method: 'POST',
          body: { email, name: name ?? '' },
        }),
      ),
  );

  tool(
    'untransfer',
    {
      title: 'Withdraw ownership offer',
      description:
        "Withdraws an offer that has not been accepted, and kills the link in the recipient's " +
        'inbox. There is no undoing one that has been accepted: the project is theirs, and only ' +
        'they can offer it back.',
      inputSchema: { project },
      annotations: destroys('Withdraw ownership offer', { idempotent: true }),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/transfer`, { method: 'DELETE' })),
  );

  // ─── money ───────────────────────────────────────────────────────────────

  tool(
    'billing',
    {
      title: 'Show billing',
      description:
        'Balance, burn rate and runway — how long what is running now can keep running. A ' +
        'suspended account refuses every deploy, and a runway measured in hours is worth telling ' +
        'your human about before it becomes an outage.',
      inputSchema: {},
      annotations: reads('Show billing'),
    },
    () => attempt(() => api.call('/v1/billing')),
  );

  tool(
    'billing_history',
    {
      title: 'Show billing history',
      description:
        'The rows the balance is folded from: metered usage every quarter hour, top-ups, credits ' +
        'and adjustments. Each carries a sentence written by the engine and an amount already ' +
        'rendered, so nothing here needs re-computing.',
      inputSchema: {},
      annotations: reads('Show billing history'),
    },
    () => attempt(() => api.call('/v1/billing/history')),
  );

  tool(
    'referrals',
    {
      title: 'Show referrals',
      description:
        "The account's invite link and code, the terms, and each signup through it — joined " +
        'date, what they topped up, what the account earned from it, and when the earning ' +
        'window ends. Only an account that has topped up at least once can invite: before that, ' +
        'eligible is false and there is no link. Earnings are balance credit, never cash. ' +
        "Signups are never named: who they are is theirs, not this conversation's.",
      inputSchema: {},
      annotations: reads('Show referrals'),
    },
    // Each signup without `display`, its GitHub login or masked email: the
    // question this answers is what the link earned, which needs no names, and
    // the people it names never chose to be read into somebody's chat. Named
    // rather than subtracted, like whoami.
    () =>
      attempt(async () => {
        const answer = (await api.call('/v1/referrals')) as { invited?: unknown[] };
        return {
          ...answer,
          invited: answer.invited?.map((row) =>
            pick(row, [
              'joined_at',
              'window_ends_at',
              'earning',
              'status',
              'topped_up_micro_usd',
              'earned_micro_usd',
            ]),
          ),
        };
      }),
  );

  // ─── credentials ─────────────────────────────────────────────────────────

  tool(
    'credentials',
    {
      title: 'List credentials',
      description:
        'Every credential, what it may do, when it was last used and when it expires — never its ' +
        'secret. The one making this very call is marked `current`. A new one, for a pipeline, ' +
        'is minted by your human with `gg creds create`, piped straight into the secret store it ' +
        'is for, because no tool here hands out a secret.',
      inputSchema: {},
      annotations: reads('List credentials'),
    },
    () => attempt(() => api.call('/v1/credentials')),
  );

  tool(
    'revoke_credential',
    {
      title: 'Revoke credential',
      description: 'Stops a credential working immediately. `credentials` gives the id.',
      inputSchema: { id: z.number().int().describe('the id from `credentials`') },
      annotations: destroys('Revoke credential', { idempotent: true }),
    },
    ({ id }) => attempt(() => api.call(`/v1/credentials/${id}`, { method: 'DELETE' })),
  );

  // ─── memory ──────────────────────────────────────────────────────────────
  //
  // Every project carries a memory: small durable facts an agent saves about a
  // codebase so the next session does not rediscover them. It is a built-in of
  // the project, like its registry — not a resource, and reachable only through
  // these tools. Each one is still one call to the engine with the caller's own
  // credential; the engine decides who may read and who may write.
  //
  // What comes back is the memory service's `text`: a rendering packed to a
  // token budget. That is the whole point of the thing, and returning the JSON
  // beside it would spend twice what it saves. See `rendered`.
  //
  // No numeric limit from the service is copied into a schema here — how long a
  // title may be, how many tags, how many links. The engine enforces them and
  // its refusals name them. The list of kinds is in a description only because
  // an agent cannot guess it and the refusal for a wrong one arrives after the
  // body was written.
  //
  // Export and import have no tool here, deliberately. They are for people and
  // scripts — a whole project in one document, unbudgeted — and every tool's
  // definition is paid for in every session's context, whether it is called or
  // not.

  const memoryId = z.number().int().describe('a memory id, the number after # in any listing');
  const memoryBudget = z
    .number()
    .int()
    .optional()
    .describe('max tokens to return. Absent takes the server default; the answer never exceeds it.');
  const memoryTags = z
    .array(z.string())
    .optional()
    .describe('short lowercase labels. NOT encrypted at rest — never put a secret in one.');
  const memoryPaths = z
    .array(z.string())
    .optional()
    .describe('files or directories this is about, relative to the repository. Not encrypted.');
  const memoryKey = z
    .string()
    .describe(
      'stable name for a mutable fact, e.g. deploy/current — a later remember with the same key ' +
        'replaces the memory holding it, moving its links. Use it for `state` memories that change. ' +
        'Not encrypted.',
    );

  tool(
    'memory_briefing',
    {
      title: 'Read project briefing',
      description:
        'What is known about a project, packed to a token budget: pinned and top-ranked memories ' +
        'in full, the rest as one-line index entries with their ids, an overview of kinds and ' +
        'tags, and last what changed in the past 7 days. `focus` and `paths` tailor it to your ' +
        'task: the memories that match come right after the pinned ones. **Call this first when ' +
        'starting work on a project**, before reading code — it is what the last session left ' +
        "for this one. Answers the memory service's own compact text, not JSON. Needs viewer.",
      inputSchema: {
        project,
        focus: z
          .string()
          .optional()
          .describe('what you are about to work on; relevant memories get part of the budget'),
        paths: z.array(z.string()).optional().describe('files or directories you will touch'),
        budget: memoryBudget,
      },
      annotations: reads('Read project briefing'),
    },
    ({ project, ...params }) =>
      attempt(async () =>
        rendered(await api.call(`/v1/projects/${seg(project)}/memory/briefing${qs(params)}`)),
      ),
  );

  tool(
    'memory_search',
    {
      title: 'Search project memory',
      description:
        "Hybrid semantic and keyword search over a project's memories: the top hits in full, the " +
        'rest as index lines, plus the strongest linked neighbours of the top hits. **Search here ' +
        'before exploring code** — a question about why something is the way it is has often been ' +
        'answered already. With no `query` it browses by rank, and the filters narrow either. An ' +
        'exact identifier is found by keyword; a paraphrase by meaning. What it returns in full ' +
        'counts as read, which ranks it higher next time. Needs viewer.',
      inputSchema: {
        project,
        query: z.string().optional().describe('a question or keywords. Absent browses by rank.'),
        k: z.number().int().optional().describe('how many hits to rank. Absent takes the default.'),
        kinds: z
          .array(z.string())
          .optional()
          .describe(
            'only these kinds: overview, architecture, decision, convention, gotcha, howto, ' +
              'reference, state',
          ),
        tags: z.array(z.string()).optional().describe('only memories carrying any of these tags'),
        paths: z
          .array(z.string())
          .optional()
          .describe('only memories on, above or below these files or directories'),
        budget: memoryBudget,
      },
      annotations: writes('Search project memory', { idempotent: false }),
    },
    ({ project, ...params }) =>
      attempt(async () => rendered(await api.call(`/v1/projects/${seg(project)}/memory${qs(params)}`))),
  );

  tool(
    'memory_get',
    {
      title: 'Read memories in full',
      description:
        'The full text of the memories named, by id or by key, with the links each one carries. ' +
        'For the ids an index line or a search gave you, or a key like deploy/current; reading ' +
        'two linked memories together strengthens the link between them. Needs viewer.',
      inputSchema: {
        project,
        ids: z.array(memoryId).optional().describe('the memories to read'),
        keys: z.array(z.string()).optional().describe('the memories to read, by key'),
      },
      annotations: writes('Read memories in full', { idempotent: false }),
    },
    ({ project, ids, keys }) =>
      attempt(async () => {
        // Neither is a read of nothing, and the engine would refuse it only
        // after the round trip; say which two fields would do.
        if (!ids?.length && !keys?.length) {
          throw new ApiFailure(400, {
            code: 'nothing_to_get',
            message: 'nothing to read: name at least one id or key',
            fix_hint: 'ids from an index line or a search, or keys like deploy/current',
          });
        }
        return rendered(
          await api.call(`/v1/projects/${seg(project)}/memory${qs({ ids: ids?.map(String), keys })}`),
        );
      }),
  );

  tool(
    'memory_related',
    {
      title: 'Follow memory links',
      description:
        'Walks the links out from one memory: everything reachable within `hops`, nearest and ' +
        'strongest first, packed to the budget. Links are undirected, and following them makes ' +
        'them stronger, so the paths agents use come first next time. Needs viewer.',
      inputSchema: {
        project,
        id: memoryId,
        hops: z.number().int().optional().describe('how far to walk, at most 3. Absent takes the default.'),
        budget: memoryBudget,
      },
      annotations: writes('Follow memory links', { idempotent: false }),
    },
    ({ project, id, ...params }) =>
      attempt(async () =>
        rendered(await api.call(`/v1/projects/${seg(project)}/memory/${id}/related${qs(params)}`)),
      ),
  );

  tool(
    'remember',
    {
      title: 'Save a memory',
      description:
        'Saves one durable fact about the project for every later session: a decision and why, ' +
        'a convention, a gotcha, how something is done, where something lives. **One fact per ' +
        'memory, in English**, with a title a future reader can pick from an index line. ' +
        'Remember what a session would otherwise have to rediscover; do not remember what the ' +
        'code says plainly, or anything transient.\n' +
        'A near-duplicate is refused with `memory_duplicate`, and the refusal lists the memories ' +
        'it collided with — `memory_update` one of those, or pass `supersedes` to replace it, ' +
        'rather than `force`, which keeps both and makes every later search worse. The answer ' +
        'names the id, and may suggest memories to link and warn about length or language.\n' +
        'Title, body and source are encrypted at rest; kind, key, tags and paths are not. **Never ' +
        'put a secret in a key, a tag or a path, and do not store credentials in memory at all** — they ' +
        'belong in an `external` resource. Needs editor.',
      inputSchema: {
        project,
        kind: z
          .string()
          .describe(
            'one of: overview, architecture, decision, convention, gotcha, howto, reference, ' +
              'state. `state` is for what is currently true and expected to change.',
          ),
        title: z.string().describe('one line, specific enough to pick from an index'),
        body: z.string().describe('markdown. The fact, and why, in as few tokens as it takes.'),
        tags: memoryTags,
        paths: memoryPaths,
        pinned: z
          .boolean()
          .optional()
          .describe('always include in briefings. For the few things every session needs.'),
        importance: z
          .number()
          .int()
          .optional()
          .describe('1 to 5; ranks it against the rest. Absent is the middle.'),
        links: z.array(memoryId).optional().describe('memories this one relates to'),
        link_note: z.string().optional().describe('why they relate, one short line'),
        supersedes: memoryId.optional().describe('the memory this replaces; its links move to the new one'),
        key: memoryKey.optional(),
        force: z.boolean().optional().describe('save even beside a near-duplicate. Almost never right.'),
        source: z.string().optional().describe('who or what wrote it, e.g. the agent and session'),
      },
      annotations: destroys('Save a memory', { idempotent: false }),
    },
    ({ project, ...body }) =>
      attempt(async () =>
        rendered(await api.call(`/v1/projects/${seg(project)}/memory`, { method: 'POST', body })),
      ),
  );

  tool(
    'memory_update',
    {
      title: 'Update a memory',
      description:
        'Changes the fields named and leaves the rest alone: correct a body, retitle, retag, ' +
        'change the kind, set or clear the key, pin or unpin, or archive with `status: ' +
        '"archived"` — an archived memory leaves every briefing, search and link walk but is not ' +
        'deleted. `confirm` says it still holds and `dispute` says it is probably wrong; editing ' +
        'the title or body also counts as confirming. This is the right answer to a ' +
        '`memory_duplicate` refusal when the existing memory is the one to amend. Key, tags and ' +
        'paths are not encrypted; keep secrets out of them. Needs editor.',
      inputSchema: {
        project,
        id: memoryId,
        title: z.string().optional(),
        body: z.string().optional().describe('markdown, replacing the whole body'),
        kind: z.string().optional().describe('one of the kinds `remember` takes'),
        tags: memoryTags.describe('replaces the whole list. Not encrypted.'),
        paths: memoryPaths.describe('replaces the whole list. Not encrypted.'),
        pinned: z.boolean().optional(),
        importance: z.number().int().optional().describe('1 to 5'),
        status: z.string().optional().describe('`active` or `archived`'),
        source: z.string().optional(),
        key: memoryKey
          .nullable()
          .optional()
          .describe('the stable name `remember` takes; null clears it. Not encrypted.'),
        confirm: z
          .boolean()
          .optional()
          .describe('it is still true: resets its age in rankings and clears a dispute'),
        dispute: z
          .boolean()
          .optional()
          .describe(
            'it is probably wrong: marks it ⚠ and lowers its rank until it is confirmed, edited or archived',
          ),
      },
      annotations: destroys('Update a memory', { idempotent: true }),
    },
    ({ project, id, ...body }) =>
      attempt(async () => {
        // An update naming no field changes nothing, and the engine would still
        // answer `Updated #id.` — indistinguishable from one that archived it.
        if (Object.values(body).every((v) => v === undefined)) {
          throw new ApiFailure(400, {
            code: 'nothing_to_update',
            message: `nothing to update on #${id}: name at least one field to change`,
            fix_hint:
              'title, body, kind, key, tags, paths, source, importance, pinned, status, confirm ' +
              'or dispute — archive with status: "archived"',
          });
        }
        return rendered(
          await api.call(`/v1/projects/${seg(project)}/memory/${id}`, { method: 'PATCH', body }),
        );
      }),
  );

  tool(
    'memory_review',
    {
      title: 'Review project memory',
      description:
        "Housekeeping report for a project's memory: likely duplicates, orphans, oversized, stale, " +
        'unread and disputed memories, and distance to the cap, packed to a budget. Call it when a ' +
        'briefing shows a ⚠ disputed count, when `remember` warns about the cap, or at the end of a ' +
        'long session. Fixes are ordinary remember supersedes=, memory_link, memory_update calls. ' +
        'Needs viewer.',
      inputSchema: { project, budget: memoryBudget },
      annotations: reads('Review project memory'),
    },
    ({ project, budget }) =>
      attempt(async () =>
        rendered(await api.call(`/v1/projects/${seg(project)}/memory/review${qs({ budget })}`)),
      ),
  );

  tool(
    'memory_link',
    {
      title: 'Link memories',
      description:
        'Associates one memory with others. Links are undirected, so linking A to B is linking B ' +
        'to A; restating one is a no-op, and a `note` says why they relate. A memory cannot link ' +
        'to itself or across projects, and each has a cap the refusal names. `memory_unlink` ' +
        'takes one away. Needs editor.',
      inputSchema: {
        project,
        id: memoryId,
        to: z.array(memoryId).describe('the memories to link it with'),
        note: z.string().optional().describe('why they relate, one short line. Not encrypted.'),
      },
      annotations: destroys('Link memories', { idempotent: true }),
    },
    ({ project, id, ...body }) =>
      attempt(async () =>
        rendered(await api.call(`/v1/projects/${seg(project)}/memory/${id}/links`, { method: 'POST', body })),
      ),
  );

  tool(
    'memory_unlink',
    {
      title: 'Unlink memories',
      description:
        'Removes the link between two memories. Undirected, so the order of the two does not ' +
        'matter; removing a link that is not there changes nothing. Needs editor.',
      inputSchema: { project, id: memoryId, other: memoryId.describe('the memory at the other end') },
      annotations: destroys('Unlink memories', { idempotent: true }),
    },
    ({ project, id, other }) =>
      attempt(async () =>
        rendered(
          await api.call(`/v1/projects/${seg(project)}/memory/${id}/links/${other}`, {
            method: 'DELETE',
          }),
        ),
      ),
  );

  // ─── deletion ────────────────────────────────────────────────────────────
  //
  // Three tools rather than one with a `kind`, because the three are three paths
  // and a dispatch here would be a place to get it wrong. All three answer
  // `approval_required` the first time and email the account owner a button;
  // calling again after the click is what actually deletes. No credential this
  // server can hold changes that — it is the one capability an agent cannot be
  // granted.

  tool(
    'destroy_service',
    {
      title: 'Destroy service',
      description:
        'Answers `approval_required` and emails the account owner a button. Call it again after ' +
        'they have clicked, within the window the hint names. Deletes the service, its ingress ' +
        'and its volume; the images stay in the registry. Jobs go the same way, taking their ' +
        'kept runs with them. Expect `approval_required`: the call completes only when the ' +
        'account owner clicks the button emailed to them, so explain the pause to your user ' +
        'instead of retrying.',
      inputSchema: { project, service },
      annotations: destroys('Destroy service', { idempotent: true }),
    },
    ({ project, service }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/services/${seg(service)}`, { method: 'DELETE' })),
  );

  tool(
    'destroy_resource',
    {
      title: 'Destroy resource',
      description:
        'Answers `approval_required` and emails the account owner a button. Call it again after ' +
        'they have clicked. **The data goes with it** — take a backup first if there is any doubt, ' +
        'and note that services still declaring it will start failing to connect. Expect ' +
        '`approval_required`: the call completes only when the account owner clicks the button ' +
        'emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: { project, resource },
      annotations: destroys('Destroy resource', { idempotent: true }),
    },
    ({ project, resource }) =>
      attempt(() =>
        api.call(`/v1/projects/${seg(project)}/resources/${seg(resource)}`, { method: 'DELETE' }),
      ),
  );

  tool(
    'destroy_project',
    {
      title: 'Destroy project',
      description:
        'Everything in it: every service, every resource, every volume, every backup. Answers ' +
        '`approval_required` and emails the account owner a button; call it again after they have ' +
        'clicked. Say plainly what will be lost before you ask for this. Expect ' +
        '`approval_required`: the call completes only when the account owner clicks the button ' +
        'emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: { project },
      annotations: destroys('Destroy project', { idempotent: true }),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}`, { method: 'DELETE' })),
  );
  // ─── recipes ─────────────────────────────────────────────────────────────

  const recipePath = (recipe: string, version?: string): string =>
    version === undefined
      ? `/v1/recipes/${seg(recipe)}`
      : `/v1/recipes/${seg(recipe)}/versions/${seg(version)}`;

  tool(
    'recipes',
    {
      title: 'List my recipes',
      description:
        'Your own recipes, the ones you published with `snap_recipe`: id, name, latest version, ' +
        'how many versions there are, and whether a snap is still copying its images.',
      inputSchema: {},
      annotations: reads('List my recipes'),
    },
    () => attempt(() => api.call('/v1/recipes')),
  );

  tool(
    'recipe',
    {
      title: 'Show recipe',
      description:
        'A recipe is a published snapshot of a project that anyone with its id can deploy into a ' +
        'NEW project of their own. The answer carries the manifest, the inputs the deployer must ' +
        'bring (names only, never values) and the monthly cost. Its deploy URL is ' +
        '`https://my.gagarin.cloud/deploy/<id>`. Public: any id will answer, yours or not. ' +
        'Omit `version` for the latest.',
      inputSchema: {
        recipe: z.string().describe('recipe id'),
        version: z.string().optional().describe('version, such as 1.2.0; the latest when omitted'),
      },
      annotations: reads('Show recipe', { openWorld: true }),
    },
    ({ recipe, version }) => attempt(() => api.call(recipePath(recipe, version))),
  );

  tool(
    'snap_recipe',
    {
      title: 'Publish project as recipe',
      description:
        'Snapshot a project as a recipe others can deploy. Owner only. A recipe never carries ' +
        "secrets: a service's env must hold plain configuration only, and anything secret must be " +
        'an external resource, which becomes an input the deployer supplies. Otherwise expect ' +
        '`env_looks_secret`, naming the variables. Other refusals to branch on: ' +
        '`recipe_unsupported` (a shape that cannot be snapped, such as an s3 resource), ' +
        '`nothing_to_snap`, `image_unpinned` (redeploy so the image is pinned by digest), ' +
        '`recipe_limit` and `version_limit` (you are at your cap), `version_below_floor` (below the ' +
        'floor; take the floor or go higher) and `nothing_changed` (identical to the latest version). Run with `dry_run` first and show your human ' +
        'the floor and the changes before the real snap. The version floor: removals, renames and ' +
        'immutable changes need a major; additions or a bigger bill need at least a minor; ' +
        'anything else is free. Omit `version` to take the floor. The real call answers 202 while ' +
        'images are copied; `recipes` shows when it is done.',
      inputSchema: {
        project,
        name: z.string().optional().describe('recipe name, unique within your account'),
        version: z.string().optional().describe('version to publish; the floor when omitted'),
        source_url: z.string().optional().describe('where the source lives, if it is public; metadata only'),
        notes: z.string().optional().describe('what this version changes, for people deploying it'),
        dry_run: z.boolean().optional().describe('report the floor and the changes without publishing'),
      },
      annotations: writes('Publish project as recipe', { idempotent: false, openWorld: true }),
    },
    ({ project, ...body }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/snap`, { method: 'POST', body })),
  );

  tool(
    'install_recipe',
    {
      title: 'Install recipe',
      description:
        'Deploy a recipe into a project. Create the project first with `create_project`: a recipe ' +
        'only goes into a new, empty project. Call once to start the copy (202, state `copying`); ' +
        'poll `recipe_install` until the state is `copied`; then call again to install. This ' +
        'installs only a recipe that declares no inputs: an input is an external resource whose ' +
        'values are usually secrets, and **these tools never carry a secret**. When `recipe` ' +
        'lists inputs, do not create the project — hand the whole install to your human: ' +
        '`gg recipe install RECIPE NEW_PROJECT --input NAME=FILE`, one env file per input, on a ' +
        'machine that has the files; gg never prints the values. Errors to branch on: ' +
        '`project_not_empty`, `inputs_missing`, `payment_required`, `project_has_recipe` (409: the ' +
        'project already has a recipe installed; use `update_recipe` to move it), ' +
        '`recipe_install_in_progress` (409: a copy or install is already running; poll ' +
        '`recipe_install` instead of calling again).',
      inputSchema: {
        project,
        recipe: z.string().describe('recipe id'),
        version: z.string().optional().describe('version to install; the latest when omitted'),
      },
      annotations: writes('Install recipe', { idempotent: true, openWorld: true }),
    },
    ({ project, ...body }) =>
      attempt(() =>
        refusingSecrets(
          api.call(`/v1/projects/${seg(project)}/recipe`, { method: 'POST', body }),
          'inputs_missing',
          () =>
            secretsGoThroughGg(
              'this recipe needs inputs',
              `gg recipe install ${body.recipe} NEW_PROJECT --input NAME=FILE`,
              `gg makes its own project, so ${project} stays empty; \`destroy_project\` removes it`,
            ),
        ),
      ),
  );

  tool(
    'recipe_install',
    {
      title: 'Show recipe install',
      description:
        'Where a recipe install stands in a project: the recipe, its state and any error, the ' +
        'inputs still required, `installed_version` against `latest_version`, and ' +
        '`update_available`. Poll this after `install_recipe` until the state is `copied`. A project ' +
        'that was not made from a recipe answers 404 `no_recipe`.',
      inputSchema: { project },
      annotations: reads('Show recipe install'),
    },
    ({ project }) => attempt(() => api.call(`/v1/projects/${seg(project)}/recipe`)),
  );

  tool(
    'remove_recipe',
    {
      title: 'Remove recipe',
      description:
        'Withdraw one version of a recipe, or the whole recipe when `version` is omitted. New ' +
        'installs stop at once; projects that already installed it keep running its frozen ' +
        'manifest. Expect `approval_required`: the call completes only when the account owner ' +
        'clicks the button emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: {
        recipe: z.string().describe('recipe id'),
        version: z.string().optional().describe('version to withdraw; the whole recipe when omitted'),
      },
      annotations: destroys('Remove recipe', { idempotent: true, openWorld: true }),
    },
    ({ recipe, version }) => attempt(() => api.call(recipePath(recipe, version), { method: 'DELETE' })),
  );

  tool(
    'recipe_diff',
    {
      title: 'Diff recipe update',
      description:
        'What updating a project to a newer recipe version would do, without doing it: the ' +
        'changes, any conflicts with what the deployer changed, what would need approval, and the ' +
        'monthly cost before and after. Env values are shown as `changed`, never in full. Pass ' +
        '`force` to preview the update `update_recipe` would make with `force`. A POST ' +
        'because it takes a body; it writes nothing.',
      inputSchema: {
        project,
        version: z.string().optional().describe('version to compare against; the latest when omitted'),
        force: z
          .boolean()
          .optional()
          .describe("plan as `update_recipe` with `force` would: taking the recipe's side on conflicts"),
      },
      annotations: reads('Diff recipe update', { openWorld: true }),
    },
    ({ project, ...body }) =>
      attempt(() => api.call(`/v1/projects/${seg(project)}/recipe/diff`, { method: 'POST', body })),
  );

  tool(
    'update_recipe',
    {
      title: 'Update recipe',
      description:
        'Move a project to a newer version of its recipe. Run `recipe_diff` first and show your ' +
        'human. Two steps like `install_recipe` when new images must be copied: the first call ' +
        'starts the copy, poll `recipe_install`, then call again. A version that declares a new ' +
        'input needs its values, which these tools never carry: hand that update to your human ' +
        'as `gg recipe update PROJECT --input NAME=FILE`. `update_conflict` means the deployer changed something the recipe also changes: ' +
        'show the diff and ask before passing `force`. Expect `approval_required` when the update ' +
        'removes something: the call completes only when the account owner clicks the button ' +
        'emailed to them, so explain the pause to your user instead of retrying.',
      inputSchema: {
        project,
        version: z.string().optional().describe('version to update to; the latest when omitted'),
        force: z
          .boolean()
          .optional()
          .describe("take the recipe's side on conflicts; only after your human agrees"),
      },
      annotations: destroys('Update recipe', { idempotent: false, openWorld: true }),
    },
    ({ project, ...body }) =>
      attempt(() =>
        refusingSecrets(
          api.call(`/v1/projects/${seg(project)}/recipe/update`, { method: 'POST', body }),
          'inputs_missing',
          () =>
            secretsGoThroughGg('this version needs inputs', `gg recipe update ${project} --input NAME=FILE`),
        ),
      ),
  );
}
