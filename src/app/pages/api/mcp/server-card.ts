import type { NextApiRequest, NextApiResponse } from 'next';
import { buildServerCard, SERVER_CARD_TYPE, sendDiscoveryDocument } from '@/lib/mcp/discovery';

/**
 * `/api/mcp/server-card/`, the MCP Server Card of this deployment (SEP-2127). Public: it tells a
 * client where `/api/mcp/` is and whether it needs a token, never a credential. Static exports have
 * no API routes, so it exists only where the MCP endpoint does.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse): void {
  sendDiscoveryDocument(req, res, SERVER_CARD_TYPE, () => buildServerCard(req));
}
