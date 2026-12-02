import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSnapshotVersion,
  isSnapshotNewer,
  isCommentaryNewer,
} from '../../src/domain/versioning.js';

const v = (sequence, revision) => ({ sequence, revision });

describe('snapshot versioning (sequence, revision), lexicographic', () => {
  it('spec examples', () => {
    assert.equal(isSnapshotNewer(v(5, 1), v(4, 9)), true, '(5,1) is newer than (4,9)');
    assert.equal(isSnapshotNewer(v(4, 2), v(4, 1)), true, '(4,2) is newer than (4,1)');
    assert.equal(isSnapshotNewer(v(4, 1), v(4, 1)), false, '(4,1) is not newer than (4,1)');
  });

  it('older sequence loses even with a higher revision', () => {
    assert.equal(isSnapshotNewer(v(3, 9), v(4, 1)), false);
  });

  it('lower revision of the same sequence loses', () => {
    assert.equal(isSnapshotNewer(v(4, 1), v(4, 2)), false);
  });

  it('anything is newer than nothing stored', () => {
    assert.equal(isSnapshotNewer(v(0, 1), null), true);
    assert.equal(isSnapshotNewer(v(0, 1), undefined), true);
  });

  it('compare is antisymmetric and zero on equal', () => {
    assert.equal(compareSnapshotVersion(v(5, 1), v(4, 9)), 1);
    assert.equal(compareSnapshotVersion(v(4, 9), v(5, 1)), -1);
    assert.equal(compareSnapshotVersion(v(4, 1), v(4, 1)), 0);
  });

  it('worked push example: delayed (3,1) after (4,1) is ignored', () => {
    assert.equal(isSnapshotNewer(v(3, 1), v(4, 1)), false);
  });
});

describe('commentary versioning (revision per ballId)', () => {
  it('higher revision replaces', () => {
    assert.equal(isCommentaryNewer({ revision: 2 }, { revision: 1 }), true);
  });
  it('equal revision is ignored (repeated poll / redelivery)', () => {
    assert.equal(isCommentaryNewer({ revision: 1 }, { revision: 1 }), false);
  });
  it('lower revision is ignored (late old copy)', () => {
    assert.equal(isCommentaryNewer({ revision: 1 }, { revision: 2 }), false);
  });
  it('new ball is inserted', () => {
    assert.equal(isCommentaryNewer({ revision: 1 }, null), true);
  });
  it('sequence is not part of the commentary version', () => {
    assert.equal(
      isCommentaryNewer({ revision: 1, sequence: 99 }, { revision: 1, sequence: 1 }),
      false,
    );
  });
});
