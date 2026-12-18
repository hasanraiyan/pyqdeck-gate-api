import { describe, expect, it } from 'vitest';
import { connectionHint, normalizeConnectionString } from '@/db/db';

describe('normalizeConnectionString', () => {
  it('turns the ambiguous sslmodes into verify-full and leaves the rest alone', () => {
    expect(normalizeConnectionString('postgres://u:p@h/db?sslmode=require')).toBe(
      'postgres://u:p@h/db?sslmode=verify-full',
    );
    expect(
      normalizeConnectionString('postgres://u:p@h/db?sslmode=require&channel_binding=require'),
    ).toBe('postgres://u:p@h/db?sslmode=verify-full&channel_binding=require');
    expect(normalizeConnectionString('postgres://u:p@h/db?sslmode=verify-full')).toBe(
      'postgres://u:p@h/db?sslmode=verify-full',
    );
    expect(normalizeConnectionString('postgres://u:p@h/db')).toBe('postgres://u:p@h/db');
  });
});

describe('connectionHint', () => {
  it('asks for the pooler on a direct Neon address', () => {
    expect(connectionHint('postgres://u:p@ep-abc-123.ap-south-1.aws.neon.tech/db')).toMatch(
      /pooler/,
    );
    expect(
      connectionHint('postgres://u:p@ep-abc-123-pooler.ap-south-1.aws.neon.tech/db'),
    ).toBeUndefined();
    expect(connectionHint('postgres://u:p@localhost:5432/db')).toBeUndefined();
  });

  it('asks for the pooler on a direct Supabase address', () => {
    expect(connectionHint('postgres://u:p@db.abcdefgh.supabase.co:5432/postgres')).toMatch(
      /pooler/,
    );
    expect(
      connectionHint('postgres://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres'),
    ).toBeUndefined();
  });
});
