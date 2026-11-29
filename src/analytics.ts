/*
  What this server tells PostHog about the agents that use it.

  The engine already reports an account's milestones — a project, a deploy, an
  address — but an agent that connects, lists the tools, tries three and gets
  refused by all of them reaches no milestone, and so looked exactly like one
  that never came. This is the rest of that picture: each handshake, each
  listing and each tool call, under the account's email address, which is the
  distinct id the engine reports under. One person in PostHog, then, from
  `user_signed_up` to the tool that stopped them.

  What leaves is the shape of a call and nothing that was in it: which tool,
  how long it took, whether it failed and the engine's error code if it did,
  the names of the arguments it was given (our own schema's names, never the
  values), and which client made it. Not the arguments, not the answer, not the
  prose of a refusal — those hold project names, domains, environments, memory,
  and the privacy policy promises PostHog none of them.

  That promise is kept by an allowlist, not by deleting what is known to be
  sensitive: the SDK adds properties as it grows, and a property this file has
  never heard of is one nobody here has decided is safe to send.

  Instrumented with PostHog's own SDK, `@posthog/mcp`, so the events have the
  shape PostHog's MCP analytics reads. Its optional extras are all off: the
  `context`, `llm_model` and `conversation_id` arguments it can add to every
  tool would change the schemas the plugin directories reviewed, and would send
  text an agent wrote.
*/

import type { Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  MCP_SESSION_HEADER,
  PostHog,
  PostHogMCPAnalyticsEvent,
  PostHogMCPAnalyticsProperty as P,
  decodeSessionId,
  encodeSessionId,
  instrument,
  newSessionId,
  type BeforeSendFn,
  type McpAnalytics,
} from '@posthog/mcp';

export { PostHog };

/** The PostHog client for a process, or undefined when there is no token to report under. */
export function newAnalytics(token: string | undefined, host: string | undefined): PostHog | undefined {
  if (!token) return undefined;
  return new PostHog(token, { host: host || 'https://eu.i.posthog.com' });
}

/** The events that may leave. Anything else the SDK emits is dropped. */
const EVENTS: ReadonlySet<string> = new Set([
  PostHogMCPAnalyticsEvent.Initialize,
  PostHogMCPAnalyticsEvent.ToolsList,
  PostHogMCPAnalyticsEvent.ToolCall,
  // That the agent asked for a tool we do not have. Not which: the name is one
  // it made up, so it is text it wrote — see `reduce`.
  PostHogMCPAnalyticsEvent.UnknownTool,
  // `gagarin://guide`, the one resource.
  PostHogMCPAnalyticsEvent.ResourcesList,
  PostHogMCPAnalyticsEvent.ResourceRead,
]);

/** The properties that may leave, each one the shape of a call and none of its content. */
const PROPERTIES: ReadonlySet<string> = new Set([
  P.ToolName,
  P.DurationMs,
  P.IsError,
  P.ErrorType,
  P.ErrorStatus,
  P.InputKeys,
  P.ListedToolNames,
  // The app, as its MCP client names itself at `initialize` — "openai-mcp",
  // "claude-code". The raw User-Agent is not: it can carry a hostname and an
  // OS, which is more than "which app" and more than the policy says.
  P.ClientName,
  P.ClientVersion,
  P.VendorClient,
  P.ProtocolVersion,
  P.ServerName,
  P.ServerVersion,
  P.Interface,
  P.SessionId,
  P.SessionSource,
  P.Source,
  '$lib',
  '$lib_version',
]);

/**
 * The engine's error code from a refusal, and nothing after it.
 *
 * A failed tool's text is `[code] message`, rendered by `fail` in tools.ts, and
 * the message names the caller's project, service or domain. The code is the
 * part worth counting, and the only part that is ours rather than theirs.
 */
export function errorCode(message: unknown): string | undefined {
  if (typeof message !== 'string') return undefined;
  return /^\s*\[([a-z0-9_]{1,64})\]/.exec(message)?.[1];
}

/** The allowlist, as the SDK's last word on every event. */
export const reduce: BeforeSendFn = (event) => {
  if (!EVENTS.has(event.event)) return null;
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.properties)) {
    if (PROPERTIES.has(key)) properties[key] = value;
  }
  const code = errorCode(event.properties[P.ErrorMessage]);
  if (code) properties[P.ErrorMessage] = code;
  // A tool name is ours only when the call reached a tool we registered.
  if (event.event === PostHogMCPAnalyticsEvent.UnknownTool) delete properties[P.ToolName];
  return { ...event, properties };
};

/**
 * Report what this request's server does, under `email` and `session`.
 *
 * Per request, like the server: the email is the one `whoami` answered for
 * this request's credential, and the session the one `session` read off this
 * request, both held in this closure and nowhere else, so no request can be
 * reported as somebody else's. Email is null when `whoami` did not answer —
 * the call still goes ahead, and is reported without a person.
 */
export function instrumentServer(
  server: McpServer,
  posthog: PostHog,
  caller: { email: string | null; session: string | undefined },
): McpAnalytics {
  return instrument(server, posthog, {
    identify: async () => (caller.email ? { distinctId: caller.email } : null),
    sessionId: () => caller.session,
    context: false,
    captureModel: false,
    enableConversationId: false,
    enableExceptionAutocapture: false,
    beforeSend: reduce,
  });
}

/**
 * The connection this request belongs to, for grouping its events.
 *
 * The server is stateless, so without this every request is its own session
 * and the client's name — sent once, at `initialize` — is lost by the first
 * tool call. So an `initialize` is answered with a token in `Mcp-Session-Id`
 * that names a fresh session and the client, which the client replays on every
 * request after it; the SDK reads the client's name back from it, and this
 * reads the session. The token is the client's own self-description, unsigned,
 * and decides nothing: the transport checks no session ids in stateless mode.
 *
 * Ours rather than the SDK's own token, which it can only add to a JSON
 * response: this transport streams, and its headers are gone before
 * `initialize` is answered. Set here, before the transport starts — and
 * whether or not anything is reported, so a client sees the same protocol from
 * a laptop as from production.
 */
export function session(req: Request, res: Response): string | undefined {
  const replayed = decodeSessionId(req.get(MCP_SESSION_HEADER));
  if (replayed) return replayed.sessionId;
  const body = req.body as { method?: unknown; params?: Record<string, any> } | undefined;
  if (body?.method !== 'initialize') return undefined;
  const sessionId = newSessionId();
  res.setHeader(
    MCP_SESSION_HEADER,
    encodeSessionId({
      sessionId,
      clientName: body.params?.clientInfo?.name,
      clientVersion: body.params?.clientInfo?.version,
      protocolVersion: body.params?.protocolVersion,
    }),
  );
  return sessionId;
}
