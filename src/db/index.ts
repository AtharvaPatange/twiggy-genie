/**
 * One tiny database port, two adapters:
 *   - node-postgres when DATABASE_URL is set (Neon, Supabase, RDS, local PG)
 *   - PGlite (Postgres compiled to WASM) otherwise: zero-setup local dev + tests
 * Both speak the same SQL, so there is a single schema and a single set of queries.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

export interface Queryable {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: 'postgres' | 'pglite';
  /** Run a multi-statement script (migrations). */
  exec(sql: string): Promise<void>;
  /** Run fn inside a transaction; rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// int8 (COUNT/SUM) and numeric come back as strings by default; all our values fit in a double.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

function createPostgres(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params as any[]);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          async query<R>(sql: string, params: unknown[] = []) {
            const res = await client.query(sql, params as any[]);
            return res.rows as R[];
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

async function createPglite(dir: string): Promise<Db> {
  let lite: PGlite;
  if (!dir || dir === 'memory' || dir.startsWith('memory://')) {
    lite = new PGlite();
  } else {
    const abs = path.resolve(dir);
    mkdirSync(abs, { recursive: true });
    lite = new PGlite(abs);
  }
  await lite.waitReady;
  return {
    kind: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await lite.query<T>(sql, params as any[]);
      return res.rows;
    },
    async exec(sql: string) {
      await lite.exec(sql);
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      return (await lite.transaction(async (t) =>
        fn({
          async query<R>(sql: string, params: unknown[] = []) {
            const res = await t.query<R>(sql, params as any[]);
            return res.rows;
          },
        }),
      )) as T;
    },
    async close() {
      await lite.close();
    },
  };
}

export async function openDb(opts: { databaseUrl?: string; pgliteDir?: string }): Promise<Db> {
  if (opts.databaseUrl) return createPostgres(opts.databaseUrl);
  return createPglite(opts.pgliteDir ?? 'memory');
}
