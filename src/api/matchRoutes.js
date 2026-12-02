// Client-facing read API. Thin: parse params, call the query service, send JSON.
//
// Caching: `Cache-Control: no-cache` = clients/proxies MAY store the response
// but MUST revalidate before reuse. Express adds a weak ETag to every JSON
// response, so revalidation of an unchanged score is a cheap 304 with no body.
// We do not allow max-age > 0: a live score must not be served stale from a
// cache we cannot invalidate. (Micro-caching at a CDN is discussed in DESIGN.md.)

import { Router } from 'express';

// Mounted at /matches (see app.js), so the middleware below only affects these routes.
export function matchRoutes({ queries }) {
  const router = Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-cache');
    next();
  });

  router.get('/', async (req, res) => {
    res.json({ matches: await queries.listMatches() });
  });

  router.get('/:id', async (req, res) => {
    res.json(await queries.getMatch(req.params.id));
  });

  router.get('/:id/score', async (req, res) => {
    res.json(await queries.getScore(req.params.id));
  });

  router.get('/:id/commentary', async (req, res) => {
    res.json(await queries.getCommentary(req.params.id));
  });

  return router;
}
