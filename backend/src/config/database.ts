import pg from 'pg';
import { getEnv } from './env.js';
import { logger } from '../utils/logger.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;

/** True quando DATABASE_URL está configurada (Postgres direto, sem PostgREST). */
export function hasDatabase(): boolean {
  const env = getEnv();
  if (env.isMock && process.env.USE_DATABASE_WITH_MOCK !== 'true') {
    return false;
  }
  return Boolean(env.DATABASE_URL);
}

export function getPool(): pg.Pool | null {
  if (!hasDatabase()) return null;

  if (!pool) {
    const env = getEnv();
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => {
      logger.error('Postgres pool error', { err: err.message });
    });
    logger.info('Postgres pool iniciado (DATABASE_URL)');
  }

  return pool;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  const db = getPool();
  if (!db) {
    throw new Error('[database] DATABASE_URL não configurada');
  }
  return db.query<T>(text, params);
}

export async function queryOne<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<T | null> {
  const result = await query<T>(text, params);
  return result.rows[0] ?? null;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/** Só para testes. */
export function resetPoolForTests(): void {
  pool = null;
}
