import type { Db } from '@/db/db';
import type { AppConfig } from '@/modules/app-config/app-config.schema';

/** The single update-policy row (FR-VER-07). */
export class AppConfigRepository {
  constructor(private readonly db: Db) {}

  async get(): Promise<AppConfig> {
    const { rows } = await this.db.query<AppConfig>(
      `select min_app_version as "minAppVersion",
              recommended_app_version as "recommendedAppVersion"
       from app_config where id = 1`,
    );
    return rows[0] ?? { minAppVersion: '', recommendedAppVersion: '' };
  }

  /** Changes only the values given. */
  async set(change: Partial<AppConfig>): Promise<AppConfig> {
    await this.db.query(
      `insert into app_config (id, min_app_version, recommended_app_version)
       values (1, coalesce($1, ''), coalesce($2, ''))
       on conflict (id) do update set
         min_app_version = coalesce($1, app_config.min_app_version),
         recommended_app_version = coalesce($2, app_config.recommended_app_version),
         updated_at = now()`,
      [change.minAppVersion ?? null, change.recommendedAppVersion ?? null],
    );
    return this.get();
  }
}
