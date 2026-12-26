import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { CITY_CENTRES, normaliseCity } from '../catalog/geo.js';
import type { AppContext } from '../context.js';
import { normaliseAllergens } from '../domain/allergens.js';
import { AppError } from '../domain/errors.js';
import { DIETS, type Diet, type User } from '../domain/types.js';

// ---------------------------------------------------------------------------
// Passwords: scrypt with a per-user salt. Parameters are stored with the hash
// so they can be raised later without invalidating existing accounts.
// ---------------------------------------------------------------------------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, keylen, { N: n, r, p, maxmem: 128 * n * r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  // Always do the work, even for unknown users, so response time does not reveal which emails exist.
  const parts = (stored ?? `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(SCRYPT.keylen).toString('base64')}`).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash!, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt!, 'base64'), Number(n), Number(r), Number(p), expected.length);
  return timingSafeEqual(actual, expected) && stored !== null;
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg', vegetarian: 'veg', 'pure veg': 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian', eggitarian: 'eggetarian', egg: 'eggetarian', ovo: 'eggetarian',
  nonveg: 'nonveg', 'non veg': 'nonveg', 'non vegetarian': 'nonveg', nonvegetarian: 'nonveg', any: 'nonveg', none: 'nonveg', omnivore: 'nonveg',
  vegan: 'vegan',
};

export function normaliseDiet(raw: unknown): Diet | null {
  const key = String(raw ?? '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  return DIET_ALIASES[key] ?? null;
}

const dietSchema = z.preprocess((v) => normaliseDiet(v) ?? v, z.enum(DIETS));
const allergensSchema = z.preprocess((v) => (v === undefined || v === null ? [] : v), z.union([z.array(z.string().max(60)).max(30), z.string().max(400)])).transform((v) => normaliseAllergens(v));
const budgetSchema = z.preprocess((v) => (v === '' || v === undefined ? null : typeof v === 'string' ? Number(v) : v), z.number().int().positive().max(1_000_000).nullable());

export const signupSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  name: z.string().trim().min(1).max(80),
  city: z.string().trim().min(1).max(60),
  address: z.string().trim().min(3, 'Please enter a delivery address').max(240),
  diet: dietSchema.default('nonveg'),
  allergens: allergensSchema,
  budget: budgetSchema.default(500),
});

export const profilePatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  city: z.string().trim().min(1).max(60).optional(),
  address: z.string().trim().min(3).max(240).optional(),
  diet: dietSchema.optional(),
  allergens: allergensSchema.optional(),
  budget: budgetSchema.optional(),
});

/** The contract in the brief: {"diet": "...", "allergens": [...], "city": "...", "budget": 500}. Every field is optional and lenient. */
export const evalProfileSchema = z
  .object({
    diet: z.unknown().optional(),
    allergens: z.unknown().optional(),
    city: z.unknown().optional(),
    budget: z.unknown().optional(),
    address: z.unknown().optional(),
    name: z.unknown().optional(),
  })
  .loose();

function rowToUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    diet: row.diet,
    allergens: row.allergens ?? [],
    budget: row.budget ?? null,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    isEval: row.is_eval,
    createdAt: new Date(row.created_at),
  };
}

export function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    diet: user.diet,
    allergens: user.allergens,
    budget: user.budget,
    city: user.city,
    address: user.address,
  };
}

function locate(cityInput: string, strict: boolean): { city: string; lat: number; lng: number } {
  const city = normaliseCity(cityInput);
  if (city) return { city, ...CITY_CENTRES[city]! };
  if (strict) {
    throw new AppError('VALIDATION_ERROR', `Twiggy does not deliver in "${cityInput}" yet.`, { hint: `Choose one of: ${Object.keys(CITY_CENTRES).join(', ')}.` });
  }
  return { city: cityInput.trim().slice(0, 60) || 'Bengaluru', lat: 0, lng: 0 };
}

export async function createUser(ctx: AppContext, input: z.infer<typeof signupSchema>): Promise<User> {
  const where = locate(input.city, true);
  const passwordHash = await hashPassword(input.password);
  const rows = await ctx.db.query(
    `INSERT INTO users (email, password_hash, name, diet, allergens, budget, city, address, lat, lng)
     VALUES ($1,$2,$3,$4,$5::text[],$6,$7,$8,$9,$10)
     ON CONFLICT (email) DO NOTHING RETURNING *`,
    [input.email, passwordHash, input.name, input.diet, input.allergens, input.budget, where.city, input.address, where.lat, where.lng],
  );
  if (!rows[0]) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists.', { hint: 'Log in instead.' });
  return rowToUser(rows[0]);
}

/** A fresh, isolated user for automated tests: no password, reachable only through the token returned alongside. */
export async function createEvalUser(ctx: AppContext, raw: unknown): Promise<User> {
  const profile = evalProfileSchema.parse(raw ?? {});
  const diet = profile.diet === undefined || profile.diet === null || profile.diet === '' ? 'nonveg' : normaliseDiet(profile.diet);
  if (!diet) {
    throw new AppError('VALIDATION_ERROR', `Unknown diet "${String(profile.diet)}".`, { hint: 'Use one of: veg, jain, eggetarian, nonveg.' });
  }
  const allergens = normaliseAllergens(profile.allergens ?? []);
  const budgetNum = profile.budget === undefined || profile.budget === null || profile.budget === '' ? null : Number(profile.budget);
  if (budgetNum !== null && (!Number.isFinite(budgetNum) || budgetNum <= 0)) {
    throw new AppError('VALIDATION_ERROR', 'budget must be a positive number of rupees.');
  }
  const cityText = typeof profile.city === 'string' && profile.city.trim() ? profile.city : 'Bengaluru';
  const where = locate(cityText, false);
  const address = typeof profile.address === 'string' && profile.address.trim() ? profile.address.trim().slice(0, 240) : `${where.city} city centre`;
  const name = typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 80) : 'Eval user';
  const email = `eval-${randomBytes(9).toString('hex')}@eval.twiggy.invalid`;
  const rows = await ctx.db.query(
    `INSERT INTO users (email, name, diet, allergens, budget, city, address, lat, lng, is_eval)
     VALUES ($1,$2,$3,$4::text[],$5,$6,$7,$8,$9,true) RETURNING *`,
    [email, name, diet, allergens, budgetNum === null ? null : Math.round(budgetNum), where.city, address, where.lat, where.lng],
  );
  return rowToUser(rows[0]);
}

export async function getUser(ctx: AppContext, id: string): Promise<User | null> {
  const rows = await ctx.db.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function login(ctx: AppContext, email: string, password: string): Promise<User> {
  const rows = await ctx.db.query<any>('SELECT * FROM users WHERE email = $1', [String(email).trim().toLowerCase()]);
  const row = rows[0];
  const ok = await verifyPassword(String(password ?? ''), row?.password_hash ?? null);
  if (!row || !ok) throw new AppError('UNAUTHENTICATED', 'Wrong email or password.');
  return rowToUser(row);
}

export async function updateProfile(ctx: AppContext, user: User, patch: z.infer<typeof profilePatchSchema>): Promise<User> {
  const where = patch.city !== undefined ? locate(patch.city, true) : { city: user.city, lat: user.lat, lng: user.lng };
  const rows = await ctx.db.query(
    `UPDATE users SET name = $2, diet = $3, allergens = $4::text[], budget = $5, city = $6, address = $7, lat = $8, lng = $9, updated_at = $10
     WHERE id = $1 RETURNING *`,
    [
      user.id,
      patch.name ?? user.name,
      patch.diet ?? user.diet,
      patch.allergens ?? user.allergens,
      patch.budget === undefined ? user.budget : patch.budget,
      where.city,
      patch.address ?? user.address,
      where.lat,
      where.lng,
      ctx.now(),
    ],
  );
  return rowToUser(rows[0]);
}

// ---------------------------------------------------------------------------
// Bearer tokens: 256 bits of randomness, shown once, stored as a SHA-256 hash.
// ---------------------------------------------------------------------------
const TOKEN_PREFIX = 'twg_';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export type TokenKind = 'session' | 'mcp' | 'eval';

export async function issueToken(ctx: AppContext, userId: string, kind: TokenKind, label: string, ttlMs: number | null) {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const now = ctx.now();
  const expiresAt = ttlMs === null ? null : new Date(now.getTime() + ttlMs);
  const rows = await ctx.db.query<{ id: string }>(
    `INSERT INTO api_tokens (user_id, token_hash, kind, label, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [userId, hashToken(token), kind, label.slice(0, 80), now, expiresAt],
  );
  return { id: rows[0]!.id, token, expires_at: expiresAt ? expiresAt.toISOString() : null };
}

export async function authenticate(ctx: AppContext, token: string | undefined | null): Promise<{ user: User; tokenId: string; kind: TokenKind } | null> {
  if (!token || !token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const now = ctx.now();
  const rows = await ctx.db.query<any>(
    `SELECT u.*, t.id AS token_id, t.kind AS token_kind, t.last_used_at AS token_last_used
     FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > $2)`,
    [hashToken(token), now],
  );
  const row = rows[0];
  if (!row) return null;
  if (!row.token_last_used || now.getTime() - new Date(row.token_last_used).getTime() > 60_000) {
    void ctx.db.query('UPDATE api_tokens SET last_used_at = $2 WHERE id = $1', [row.token_id, now]).catch(() => undefined);
  }
  return { user: rowToUser(row), tokenId: row.token_id, kind: row.token_kind };
}

export async function revokeToken(ctx: AppContext, userId: string, tokenId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(tokenId)) return false;
  const rows = await ctx.db.query('UPDATE api_tokens SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id', [tokenId, userId, ctx.now()]);
  return rows.length > 0;
}

export async function listTokens(ctx: AppContext, userId: string) {
  const rows = await ctx.db.query<any>(
    `SELECT id, kind, label, created_at, last_used_at, expires_at FROM api_tokens
     WHERE user_id = $1 AND revoked_at IS NULL AND kind = 'mcp' AND (expires_at IS NULL OR expires_at > $2) ORDER BY created_at DESC`,
    [userId, ctx.now()],
  );
  return rows.map((r) => ({
    id: r.id as string,
    label: r.label as string,
    created_at: new Date(r.created_at).toISOString(),
    last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    expires_at: r.expires_at ? new Date(r.expires_at).toISOString() : null,
  }));
}
