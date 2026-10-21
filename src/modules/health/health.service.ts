export interface HealthStatus {
  status: 'ok';
  version: string;
  uptimeSeconds: number;
  timestamp: string;
}

export const healthService = {
  getStatus(): HealthStatus {
    return {
      status: 'ok',
      // Set by npm when started via `npm run`; override with APP_VERSION in deploys.
      version: process.env.APP_VERSION ?? process.env.npm_package_version ?? 'unknown',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  },
};
