import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';

/**
 * Rate-limit key for a request. Behind Cloudflare, `req.ip` is the Cloudflare edge address, so every
 * visitor of one edge would share a single bucket. With `trustCloudflare`, the real client address
 * from `CF-Connecting-IP` is used instead. Only enable it when the origin is reachable through
 * Cloudflare alone, because anyone who can call the origin directly could forge that header.
 */
export function clientKey(trustCloudflare: boolean) {
  return (req: Request): string => {
    const cf = trustCloudflare ? req.get('cf-connecting-ip')?.trim() : undefined;
    return ipKeyGenerator(cf || req.ip || '');
  };
}
