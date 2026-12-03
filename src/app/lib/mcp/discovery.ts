import { createHash } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { getClientRuntimeConfig } from '../../components/util';
import { canonicalRegistryUrl } from '../auth/config';
import { getServerRuntimeConfig } from '../docs-api/runtime-config';
import { basePath } from './result';
import { MCP_SERVER_VERSION } from './server';

/**
 * Discovery documents for the MCP endpoint, per the MCP Server Card extension (SEP-2127,
 * https://github.com/modelcontextprotocol/ext-server-card, `docs/discovery.md`):
 *
 * - The **Server Card** at `<streamable-http-url>/server-card`, the location the extension reserves,
 *   so `/api/mcp/server-card/`. It names the server and gives its remote endpoint. It lists no tools;
 *   clients read those from `tools/list` after they connect.
 * - The **AI Catalog** at `/.well-known/ai-catalog.json` (rewritten to `/api/ai-catalog/`), which links
 *   to the card so a client can find the endpoint from the site URL alone.
 *
 * Both are public by design: they hold no credential, only where to connect and whether a token is
 * needed. A registry deployment authenticates with a bearer token (`handoff-app login` or Account →
 * Access tokens); the card declares that as a required, secret `Authorization` header input.
 */

export const SERVER_CARD_TYPE = 'application/mcp-server-card+json';
export const AI_CATALOG_TYPE = 'application/ai-catalog+json';
const SERVER_CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/**
 * The public origin plus base path. `AUTH_URL` is the canonical URL a registry is configured with,
 * and it already carries the base path. Without it (workspace, or a registry behind a proxy that
 * sets no `AUTH_URL`), the request's forwarded protocol and host stand in.
 */
export const publicBaseUrl = (req: NextApiRequest): string => {
  const canonical = canonicalRegistryUrl();
  if (canonical) return `${canonical.origin}${canonical.pathname.replace(/\/+$/, '')}`;
  const proto = String(req.headers['x-forwarded-proto'] || 'http')
    .split(',')[0]
    .trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
    .split(',')[0]
    .trim();
  const base = basePath().startsWith('%') ? '' : basePath().replace(/\/+$/, '');
  return `${proto}://${host}${base}`;
};

const hostOf = (baseUrl: string): string => new URL(baseUrl).hostname;

/** Reverse-DNS server name the card schema requires, from the deployment's host: `com.example.registry/handoff`. */
const serverName = (baseUrl: string): string => {
  const reversed = hostOf(baseUrl)
    .split('.')
    .reverse()
    .join('.')
    .replace(/[^a-zA-Z0-9.-]/g, '-');
  return `${reversed || 'localhost'}/handoff`;
};

const siteTitle = (): string => {
  try {
    return getClientRuntimeConfig()?.app?.title || 'Handoff';
  } catch {
    return 'Handoff';
  }
};

export const mcpEndpointUrl = (baseUrl: string): string => `${baseUrl}/api/mcp/`;
export const serverCardUrl = (baseUrl: string): string => `${baseUrl}/api/mcp/server-card/`;

export const buildServerCard = (req: NextApiRequest) => {
  const baseUrl = publicBaseUrl(req);
  const isRegistry = getServerRuntimeConfig().mode === 'registry';
  const title = siteTitle();
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: serverName(baseUrl),
    version: MCP_SERVER_VERSION,
    title,
    description: `${title}: components, design tokens and documentation pages, served by Handoff.`,
    websiteUrl: `${baseUrl}/`,
    repository: { url: 'https://github.com/Convertiv/handoff-app', source: 'github' },
    remotes: [
      {
        type: 'streamable-http',
        url: mcpEndpointUrl(baseUrl),
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        ...(isRegistry
          ? {
              headers: [
                {
                  name: 'Authorization',
                  description:
                    'Bearer access token with read access. Get one with `handoff-app login --url ' +
                    baseUrl +
                    '` or under Account → Access tokens.',
                  isRequired: true,
                  isSecret: true,
                  value: 'Bearer {token}',
                  variables: { token: { description: 'Handoff access token (hnd_…)', isRequired: true, isSecret: true } },
                },
              ],
            }
          : {}),
      },
    ],
  };
};

export const buildAiCatalog = (req: NextApiRequest) => {
  const baseUrl = publicBaseUrl(req);
  return {
    specVersion: '1.0',
    entries: [{ identifier: `urn:air:${hostOf(baseUrl)}:mcp:handoff`, type: SERVER_CARD_TYPE, url: serverCardUrl(baseUrl) }],
  };
};

/**
 * Send a discovery document with the headers the extension asks for: open CORS for GET, one hour of
 * public caching, and an ETag that a matching `If-None-Match` answers with 304.
 *
 * The documents exist only where the MCP endpoint does, so a build with `runtime.mcp: false` answers
 * 404 here too.
 */
export const sendDiscoveryDocument = (req: NextApiRequest, res: NextApiResponse, contentType: string, build: () => unknown): void => {
  if (!getServerRuntimeConfig().mcp) {
    res.status(404).end();
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.status(405).end();
    return;
  }
  const body = JSON.stringify(build());
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }
  if (method === 'HEAD') {
    res.status(200).end();
    return;
  }
  // `end`, not `send`: `send` replaces this ETag with its own, which If-None-Match would then never match.
  res.status(200).end(body);
};
