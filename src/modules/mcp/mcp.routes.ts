import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { Request, RequestHandler } from 'express';
import type { ContentService } from '@/modules/content/content.service';
import { registerPublicTools } from '@/modules/mcp/mcp.tools';
import type { SearchService } from '@/modules/search/search.service';

/**
 * The public MCP endpoint (Streamable HTTP, stateless). It has no sign-in: every tool only reads
 * what the REST API already serves to everyone. Mount it at /mcp, after the rate limiter.
 */
export function createMcpRouter(content: ContentService, search: SearchService): RequestHandler {
  // A new server per request keeps the endpoint stateless, so it scales like the rest of the API.
  const createServer = () => {
    const server = new McpServer({ name: 'pyqdeck-gate-mcp-server', version: '1.0.0' });
    registerPublicTools(server, content, search);
    return server;
  };
  const handle = toNodeHandler(createMcpHandler(createServer));
  return (req: Request, res, next) => {
    handle(req, res, req.body).catch(next);
  };
}
