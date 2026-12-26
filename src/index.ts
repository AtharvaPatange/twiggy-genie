import { createApp, createContext } from './app.js';
import { startSimulator } from './commerce/orders.js';

async function main() {
  const ctx = await createContext();
  const { config, seed } = ctx;
  console.log(
    `[twiggy] database: ${ctx.db.kind} | catalogue: ${seed.restaurants} restaurants, ${seed.dishes} dishes` +
      (seed.seeded ? ` (seeded; ${seed.flagged} descriptions had instruction-like text removed)` : ' (up to date)'),
  );
  const stopSimulator = startSimulator(ctx);
  const app = createApp(ctx);
  const server = app.listen(config.port, (err?: Error) => {
    // Express 5 reports a failed listen (port in use) through this callback instead of throwing.
    if (err) {
      console.error(`[twiggy] could not listen on port ${config.port}: ${err.message}. Set PORT to a free port.`);
      process.exit(1);
    }
    console.log(`[twiggy] listening on ${config.publicUrl}`);
    console.log(`[twiggy] MCP endpoint: ${config.publicUrl}/mcp`);
    console.log(`[twiggy] Genie model: ${config.llm.provider} / ${config.llm.model}${config.llm.provider === 'offline' ? ' (no API key set: rule-based engine)' : ''}`);
    console.log(`[twiggy] order simulator: ${config.simSpeed}x (1 simulated minute = ${(60 / config.simSpeed).toFixed(1)}s)`);
  });

  const shutdown = (signal: string) => {
    console.log(`[twiggy] ${signal} received, shutting down`);
    stopSimulator();
    server.close(() => {
      void ctx.db.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[twiggy] failed to start:', err);
  process.exit(1);
});
