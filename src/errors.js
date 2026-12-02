// Typed errors that the HTTP error handler maps to status codes.
// Anything that is not one of these becomes a 500.

export class ValidationError extends Error {
  /** @param {string} message @param {{ path: string, message: string }[]} [issues] */
  constructor(message, issues = []) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
    this.issues = issues;
  }
}

/**
 * A provider sent data for a provider match id we have no mapping for.
 * 422: the payload is well-formed but cannot be processed. Retrying the same
 * message will not help until someone adds the mapping (seed/config).
 */
export class UnknownProviderMatchError extends Error {
  constructor(provider, providerMatchId) {
    super(`No client match is mapped to ${provider} match "${providerMatchId}"`);
    this.name = 'UnknownProviderMatchError';
    this.status = 422;
    this.provider = provider;
    this.providerMatchId = providerMatchId;
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.status = 404;
  }
}
