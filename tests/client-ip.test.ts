import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { clientKey } from '@/common/middlewares/client-ip';

const req = (ip: string, cf?: string) =>
  ({ ip, get: (h: string) => (h === 'cf-connecting-ip' ? cf : undefined) }) as unknown as Request;

describe('clientKey', () => {
  it('uses the Cloudflare visitor address when trusted', () => {
    const key = clientKey(true);
    expect(key(req('172.69.1.1', '49.36.10.5'))).toBe('49.36.10.5');
    expect(key(req('172.69.1.1', '49.36.10.5'))).not.toBe(key(req('172.69.1.1', '49.36.10.6')));
  });

  it('ignores the header unless trusted, so it cannot be forged', () => {
    expect(clientKey(false)(req('172.69.1.1', '49.36.10.5'))).toBe('172.69.1.1');
  });

  it('falls back to req.ip when the header is missing', () => {
    expect(clientKey(true)(req('172.69.1.1'))).toBe('172.69.1.1');
  });
});
