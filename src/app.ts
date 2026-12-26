import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { createGenie, type Genie } from './agent/genie.js';
import { Catalog, seedCatalog } from './catalog/store.js';
import { loadConfig, type Config } from './config.js';
import { EventBus, type AppContext } from './context.js';
import { openDb } from './db/index.js';
import { migrate } from './db/schema.js';
import { apiRouter } from './http/api.js';
import { errorHandler } from './http/middleware.js';
import { mountMcp } from './mcp/server.js';
import { createWeather } from './weather.js';

/** Opens the database, applies migrations, seeds the catalogue and loads it into memory. */
export async function createContext(overrides: Partial<Config> = {}, now: () => Date = () => new Date()): Promise<AppContext & { seed: Awaited<ReturnType<typeof seedCatalog>> }> {
  const config = { ...loadConfig(), ...overrides };
  const db = await openDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir });
  await migrate(db);
  const seed = await seedCatalog(db, config.dataDir);
  const catalog = await Catalog.load(db);
  return { config, db, catalog, events: new EventBus(), weather: createWeather({ enabled: config.weatherEnabled, now }), now, seed };
}

export function createApp(ctx: AppContext, deps: { genie?: Genie; webDir?: string } = {}): Express {
  const app = express();
  const genie = deps.genie ?? createGenie(ctx);
  app.disable('x-powered-by');
  if (ctx.config.nodeEnv === 'production') app.set('trust proxy', 1);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, restaurants: ctx.catalog.restaurants.size, dishes: ctx.catalog.dishes.size, db: ctx.db.kind, genie: genie.provider });
  });

  app.use(express.json({ limit: '100kb' }));

  // The MCP endpoint is mounted before helmet: it is a cross-origin API for other programs, with its own headers.
  mountMcp(app, ctx);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
    }),
  );

  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', apiRouter(ctx, genie));

  // The built web app, if present. In development the Vite dev server serves it and proxies /api here.
  const webDir = deps.webDir ?? path.resolve('web/dist');
  if (existsSync(path.join(webDir, 'index.html'))) {
    app.use(express.static(webDir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/|mcp$|healthz$).*/, (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('text/plain').send(
        [
          'Twiggy is running.',
          '',
          'REST API:   /api  (see README.md)',
          'MCP server: /mcp  (Streamable HTTP, Authorization: Bearer <token>)',
          'Test token: POST /api/eval/token  {"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}',
          '',
          'The Genie web app has not been built yet. Run: npm run build',
        ].join('\n'),
      );
    });
  }

  app.use(errorHandler);
  return app;
}
