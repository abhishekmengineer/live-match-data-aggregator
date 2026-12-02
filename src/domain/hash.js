// Content hash of a provider payload, independent of JSON key order.
// Used to detect a provider reusing a deliveryId for DIFFERENT content.
// {"a":1,"b":2} and {"b":2,"a":1} hash the same; any value change does not.

import { createHash } from 'node:crypto';

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize); // array order IS meaningful
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonicalize(value[k])]),
    );
  }
  return value;
}

export function payloadHash(payload) {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}
