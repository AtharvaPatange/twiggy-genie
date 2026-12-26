import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { authenticate, type TokenKind } from '../auth/service.js';
import type { AppContext } from '../context.js';
import { AppError, isAppError } from '../domain/errors.js';
import type { User } from '../domain/types.js';

export const SESSION_COOKIE = 'twiggy_session';

export interface AuthInfo {
  user: User;
  tokenId: string;
  kind: TokenKind;
  via: 'cookie' | 'bearer';
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    try {
      out[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      /* ignore a malformed cookie */
    }
  }
  return out;
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1]! : null;
}

/**
 * Secure cookies whenever the request arrived over HTTPS (directly, or through the
 * platform's proxy, which production trusts for X-Forwarded-Proto). Tying it to the
 * request rather than to NODE_ENV keeps sign-in working for a production build that
 * is run over plain http on localhost, e.g. `docker compose up`.
 */
const overHttps = (res: Response): boolean => Boolean(res.req?.secure);

export function setSessionCookie(ctx: AppContext, res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: overHttps(res),
    maxAge: ctx.config.sessionTtlDays * 86_400_000,
    path: '/',
  });
}

export function clearSessionCookie(_ctx: AppContext, res: Response): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: overHttps(res), path: '/' });
}

/** Resolves the caller from a Bearer token (API clients) or the session cookie (the web app). */
export async function resolveAuth(ctx: AppContext, req: Request): Promise<AuthInfo | null> {
  const bearer = bearerToken(req);
  if (bearer) {
    const found = await authenticate(ctx, bearer);
    return found ? { ...found, via: 'bearer' } : null;
  }
  const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (cookie) {
    const found = await authenticate(ctx, cookie);
    return found ? { ...found, via: 'cookie' } : null;
  }
  return null;
}

/**
 * Cookie-authenticated writes must come from our own pages. SameSite=Lax
 * already blocks cross-site POSTs in modern browsers; the Origin check is the
 * belt to that pair of braces. Bearer-token callers are exempt: a token in a
 * header cannot be sent by a browser on someone else's behalf.
 */
function crossSite(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

export function requireUser(ctx: AppContext): RequestHandler {
  return async (req, res, next) => {
    const auth = await resolveAuth(ctx, req);
    if (!auth) {
      throw new AppError('UNAUTHENTICATED', 'Sign in, or send "Authorization: Bearer <token>".', {
        hint: 'Get a token from POST /api/eval/token, or create one in the web app under Profile -> MCP access.',
      });
    }
    if (auth.via === 'cookie' && crossSite(req)) throw new AppError('FORBIDDEN', 'Cross-site request blocked.');
    res.locals.auth = auth;
    next();
  };
}

export function authOf(res: Response): AuthInfo {
  return res.locals.auth as AuthInfo;
}

/** zod -> our typed VALIDATION_ERROR, with one readable line per problem. */
export function parseInput<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`);
  throw new AppError('VALIDATION_ERROR', problems.join('; '), { details: { problems } });
}

export function limiter(opts: { windowMs: number; limit: number; byUser?: boolean; message?: string }): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req, res) => {
      const auth = opts.byUser ? (res.locals.auth as AuthInfo | undefined) : undefined;
      return auth ? `u:${auth.user.id}` : ipKeyGenerator(req.ip ?? '');
    },
    handler: (_req, res) => {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: opts.message ?? 'Too many requests. Slow down and retry shortly.' } });
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (isAppError(err)) {
    res.status(err.status).json({ error: err.toJSON() });
    return;
  }
  const anyErr = err as { type?: string; status?: number; message?: string };
  if (anyErr?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'The request body is not valid JSON.' } });
    return;
  }
  if (anyErr?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'VALIDATION_ERROR', message: 'The request body is too large.' } });
    return;
  }
  console.error(`[error] ${req.method} ${req.path}:`, err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong on our side.' } });
}

/** Server-sent events with heartbeats so proxies keep the connection open. */
export function openSse(req: Request, res: Response): { send: (event: string, data: unknown) => void; close: () => void; closed: () => boolean } {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  let done = false;
  const heartbeat = setInterval(() => {
    if (!done) res.write(': ping\n\n');
  }, 15_000);
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(heartbeat);
  };
  res.on('close', finish);
  return {
    send(event, data) {
      if (done) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (done) return;
      finish();
      res.end();
    },
    closed: () => done,
  };
}
