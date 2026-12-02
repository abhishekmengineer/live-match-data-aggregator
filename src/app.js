// Builds the Express app from injected dependencies. Does NOT listen.
// server.js calls listen(); tests pass the app to supertest directly.

import express from 'express';
import { webhookRoutes } from './ingest/webhookRoutes.js';
import { matchRoutes } from './api/matchRoutes.js';
import { healthRoutes } from './api/healthRoutes.js';
import { createMatchQueryService } from './services/matchQueryService.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';

/**
 * @param {{ pool: import('pg').Pool, primaryProvider?: string, log?: Console }} deps
 */
export function buildApp({ pool, primaryProvider = 'provider-a', log = console }) {
  const app = express();
  app.disable('x-powered-by');

  // Provider events are small; a cap stops a broken or hostile sender from
  // making us buffer huge bodies. Only application/json is parsed; any other
  // content type leaves req.body undefined -> 400 from validation.
  app.use(express.json({ limit: '100kb' }));

  // Ingest
  app.use(webhookRoutes({ pool, log }));

  // Client read API
  const queries = createMatchQueryService({ pool, primaryProvider });
  app.use('/matches', matchRoutes({ queries }));
  app.use(healthRoutes({ pool }));

  app.use(notFoundHandler);
  app.use(errorHandler(log));
  return app;
}
