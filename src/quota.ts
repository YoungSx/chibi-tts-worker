import { ApiError } from './errors.ts';

export function createQuota(ctx: DurableObjectState): void {
  ctx.storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS quota (id INTEGER PRIMARY KEY CHECK(id = 1), day TEXT NOT NULL, used INTEGER NOT NULL)',
  );
}

export function consumeQuota(ctx: DurableObjectState, configured: string | undefined): void {
  const count = Number(configured ?? '1000');
  const limit = Number.isInteger(count) && count >= 1 && count <= 10_000 ? count : 1000;
  const day = new Date().toISOString().slice(0, 10);
  const updated = ctx.storage.sql
    .exec<{ used: number }>(
      `INSERT INTO quota(id, day, used) VALUES (1, ?, 1)
     ON CONFLICT(id) DO UPDATE SET day = excluded.day,
       used = CASE WHEN quota.day = excluded.day THEN quota.used + 1 ELSE 1 END
     WHERE quota.day != excluded.day OR quota.used < ? RETURNING used`,
      day,
      limit,
    )
    .toArray();
  if (!updated.length)
    throw new ApiError(
      429,
      'The daily model request limit has been reached. It resets at 00:00 UTC.',
      'daily_limit_exceeded',
    );
}
