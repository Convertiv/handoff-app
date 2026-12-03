import type { NextApiRequest, NextApiResponse } from 'next';
import { AI_CATALOG_TYPE, buildAiCatalog, sendDiscoveryDocument } from '@/lib/mcp/discovery';

/**
 * The AI Catalog of this deployment, served at `/.well-known/ai-catalog.json` through a rewrite in
 * `next.config.mjs`. It links to the MCP Server Card so a client can find `/api/mcp/` from the site
 * URL alone.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse): void {
  sendDiscoveryDocument(req, res, AI_CATALOG_TYPE, () => buildAiCatalog(req));
}
