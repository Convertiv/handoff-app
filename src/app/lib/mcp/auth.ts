import type { NextApiRequest, NextApiResponse } from 'next';
import { consumeAuthRateLimit, isRegistryTokenPrincipal, REGISTRY_READ_SCOPE } from '@handoff/registry/auth';
import type { RegistryDatabase } from '@handoff/registry/db/client';
import { getServerRuntimeConfig, isAnonymousAccessPaused } from '../docs-api/runtime-config';
import { getRegistryConnection, RegistryConnectionError } from '../registry-connection';
import { authorizeRegistryRequest, readRegistryCredential } from '../registry-api/auth';
import type { McpPrincipal } from './tool';

/**
 * Read authorization for the MCP endpoint.
 *
 * Workspace mode is open, since a local docs app has no credential to present. Registry mode wants a
 * token carrying `registry:read`, presented the way the rest of the registry API takes it
 * (`Authorization: Bearer` or `X-Handoff-Api-Key`).
 *
 * A registry built with `runtime.anonymous.mcp` also answers a request that carries no credential at
 * all. Such a caller is anonymous: it is rate limited per client address and per deployment, it sees
 * read-only tools only, and the deployment can pause it with `HANDOFF_ANONYMOUS_DISABLED`. A request
 * that carries a credential always takes the token path, so a bad token is never downgraded to
 * anonymous.
 *
 * This check authorizes reading only. Each tool that writes checks its own scope per call.
 */

/** JSON-RPC error codes this guard can produce, keyed by HTTP status. */
const JSONRPC_CODE_BY_STATUS: Record<number, number> = {
  400: -32600,
  401: -32001,
  403: -32003,
  429: -32029,
  503: -32003,
};

/**
 * Write a JSON-RPC failure. The request never reaches the transport, so the envelope is built by
 * hand; `id: null` is what a client expects when the failure cannot be tied to a request.
 */
const sendMcpError = (res: NextApiResponse, status: number, message: string): void => {
  res.status(status).json({ jsonrpc: '2.0', error: { code: JSONRPC_CODE_BY_STATUS[status] ?? -32603, message }, id: null });
};

const STATUS_BY_CODE: Record<string, number> = { bad_request: 400, unauthorized: 401, forbidden: 403 };

export interface McpAuthorization {
  principal: McpPrincipal;
  /** No credential was presented and anonymous access let the request in. */
  anonymous?: boolean;
}

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * The client address. Vercel and most proxies set `x-forwarded-for` and drop what the client sent;
 * a host that passes the header through lets a client choose its own bucket, so put a proxy in front.
 */
const clientAddress = (req: NextApiRequest): string => {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  const realIp = req.headers['x-real-ip'];
  return first || (Array.isArray(realIp) ? realIp[0] : realIp) || req.socket?.remoteAddress || 'unknown';
};

/** Charge one anonymous request to the deployment's daily budget and the caller's per-minute budget. */
const admitAnonymous = async (req: NextApiRequest, res: NextApiResponse, db: RegistryDatabase): Promise<boolean> => {
  const { anonymous } = getServerRuntimeConfig();
  const daily = await consumeAuthRateLimit(db, {
    bucket: 'mcp_anonymous_daily',
    identifier: 'deployment',
    limit: anonymous.requestsPerDay,
    windowMs: DAY_MS,
  });
  if (!daily.allowed) {
    res.setHeader('Retry-After', String(daily.retryAfterSeconds));
    sendMcpError(
      res,
      429,
      'This public registry has used its anonymous request budget for today. Try again tomorrow, or use an access token.'
    );
    return false;
  }
  const perClient = await consumeAuthRateLimit(db, {
    bucket: 'mcp_anonymous',
    identifier: clientAddress(req),
    limit: anonymous.requestsPerMinute,
    windowMs: MINUTE_MS,
  });
  if (!perClient.allowed) {
    res.setHeader('Retry-After', String(perClient.retryAfterSeconds));
    sendMcpError(res, 429, `Too many anonymous requests. Try again in ${perClient.retryAfterSeconds} seconds.`);
    return false;
  }
  return true;
};

/**
 * Authorize an MCP request. Returns `null` once a failure response has been written, and runs before
 * the server is built so a rejected caller never reaches a tool handler.
 */
export const authorizeMcpRequest = async (req: NextApiRequest, res: NextApiResponse): Promise<McpAuthorization | null> => {
  const runtime = getServerRuntimeConfig();
  if (runtime.mode !== 'registry') {
    return { principal: null };
  }

  try {
    const { db } = await getRegistryConnection();
    const credential = readRegistryCredential(req);
    if (credential.kind === 'credential' && !credential.credential && runtime.anonymous.mcp) {
      if (isAnonymousAccessPaused()) {
        sendMcpError(res, 401, 'Anonymous access to this registry is paused. Use an access token.');
        return null;
      }
      return (await admitAnonymous(req, res, db)) ? { principal: null, anonymous: true } : null;
    }
    const auth = await authorizeRegistryRequest(req, db, REGISTRY_READ_SCOPE);
    if (!auth.ok) {
      sendMcpError(res, STATUS_BY_CODE[auth.code!] ?? 401, auth.message!);
      return null;
    }
    const principal = auth.principal!;
    return {
      principal: isRegistryTokenPrincipal(principal) ? { userId: principal.userId, role: principal.role, scopes: principal.scopes } : null,
    };
  } catch (error) {
    if (error instanceof RegistryConnectionError) {
      sendMcpError(res, 503, error.message);
      return null;
    }
    console.error('MCP authorization failed.', error);
    sendMcpError(res, 500, 'Unexpected MCP authorization error.');
    return null;
  }
};
