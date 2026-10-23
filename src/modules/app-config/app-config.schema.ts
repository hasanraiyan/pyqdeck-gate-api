import { z } from 'zod';

/** `x.y.z`, or empty for "no policy". */
export const policyVersion = z
  .string()
  .regex(/^(\d{1,4}\.\d{1,4}\.\d{1,4})?$/, 'Use x.y.z or leave empty');

export interface AppConfig {
  minAppVersion: string;
  recommendedAppVersion: string;
}
