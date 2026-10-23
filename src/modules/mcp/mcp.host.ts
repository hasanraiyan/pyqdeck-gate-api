import type { RequestHandler } from 'express';
import { AppError } from '@/common/errors/app-error';

/**
 * Gives MCP its own domain. On `domain` the MCP endpoint answers at `/` and `/mcp` and every other
 * path is a 404 (apart from the health check, so a monitor can still reach the service). Other
 * hosts pass through untouched.
 */
export function mcpDomain(domain: string, mcp: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (req.hostname.toLowerCase() !== domain) return next();
    if (req.path === '/' || req.path === '/mcp') return mcp(req, res, next);
    if (req.path.startsWith('/api/v1/health')) return next();
    next(AppError.notFound('This domain only serves MCP, at / or /mcp.'));
  };
}
