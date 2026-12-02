import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { providerOrder, selectProvider } from '../../src/domain/precedence.js';

describe('providerOrder', () => {
  it('A primary => [A, B]', () => {
    assert.deepEqual(providerOrder('provider-a'), ['provider-a', 'provider-b']);
  });
  it('B primary => [B, A]', () => {
    assert.deepEqual(providerOrder('provider-b'), ['provider-b', 'provider-a']);
  });
  it('unknown primary throws', () => {
    assert.throws(() => providerOrder('provider-x'));
  });
});

describe('selectProvider', () => {
  const order = providerOrder('provider-a');
  const has = (...providers) => (p) => providers.includes(p);

  it('primary wins when both have data (no cross-provider comparison)', () => {
    assert.equal(selectProvider(order, has('provider-a', 'provider-b')), 'provider-a');
  });
  it('falls back to the secondary when the primary has no data', () => {
    assert.equal(selectProvider(order, has('provider-b')), 'provider-b');
  });
  it('null when nobody has data', () => {
    assert.equal(selectProvider(order, has()), null);
  });
  it('is deterministic: same inputs, same answer', () => {
    const results = new Set(Array.from({ length: 50 }, () => selectProvider(order, has('provider-a', 'provider-b'))));
    assert.deepEqual([...results], ['provider-a']);
  });
});
