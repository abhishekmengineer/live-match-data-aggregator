// Single place that turns errors into HTTP responses.
// Shape: { error: { code, message, issues? } }
//
// 4xx = the caller's fault, permanent for that request (provider: don't retry).
// 5xx = our fault or a dependency failure, transient (provider: retry).

import { NotFoundError, UnknownProviderMatchError, ValidationError } from '../errors.js';

const CLIENT_ERRORS = [
  [ValidationError, 'invalid_payload'],
  [UnknownProviderMatchError, 'unknown_provider_match'],
  [NotFoundError, 'not_found'],
];

const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
  '57P01', // admin_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
]);

export function errorHandler(log = console) {
  // Express recognises an error handler by its arity: it MUST declare 4 params.
  return (err, req, res, _next) => {
    // Our typed errors
    const known = CLIENT_ERRORS.find(([Type]) => err instanceof Type);
    if (known) {
      return res.status(err.status).json({
        error: {
          code: known[1],
          message: err.message,
          ...(err.issues?.length ? { issues: err.issues } : {}),
        },
      });
    }

    // express.json() errors: malformed JSON (400), body too large (413), ...
    if (err.type && err.status && err.status < 500) {
      return res.status(err.status).json({
        error: { code: err.type, message: err.expose ? err.message : 'Bad request' },
      });
    }

    // Pool timeout ("timeout exceeded when trying to connect") or connection loss.
    const dbDown = DB_UNAVAILABLE_CODES.has(err.code) || /timeout exceeded when trying to connect/i.test(err.message);
    log.error(`[http] ${req.method} ${req.originalUrl} failed:`, err);
    return res.status(dbDown ? 503 : 500).json({
      error: {
        code: dbDown ? 'database_unavailable' : 'internal_error',
        message: 'Temporary failure; retry the request.',
      },
    });
  };
}

/** Unmatched route -> JSON 404 instead of Express' HTML page. */
export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'not_found', message: `No route ${req.method} ${req.path}` } });
}
