import test from 'node:test';
import assert from 'node:assert/strict';
import { detector } from './helpers/grants.mjs';

test('Fault control: transient concurrent writers are detected even with a clean final snapshot', () => {
  const d = detector();
  const a = { key: 'g1', valid: true, paths: ['src'], mode: 'exclusive', repo: 'project' };
  const b = { ...a, key: 'g2', paths: ['src/file'] };
  const w = { key: 'g2', path: 'src/file', repo: 'project' };
  d.observe([a, { ...b, repo: 'other' }]);
  d.observe([a]);
  d.observe([b], w);
  assert.equal(d.result().conflicting_grants, 0);
  d.observe([a, b], w);
  d.observe([b, a]);
  d.observe([{ ...a, valid: false }, b]);
  d.observe([]);
  assert.deepEqual(d.result(), {
    grant_samples: 7,
    invalid_grants: 1,
    conflicting_grants: 1,
    observed_writes: 2,
    conflicting_writes: 1,
  });
});

test('An unobserved denial interval still poisons a restored generation', () => {
  const d = detector(),
    g = { key: 1, valid: true, paths: ['x'], mode: 'exclusive', repo: 'r' };
  d.observe([g]);
  d.permission(1, false);
  d.permission(1, true);
  d.observe([g], { key: 1, path: 'x', repo: 'r' });
  d.observe([{ ...g, key: 2 }]);
  assert.equal(d.result().invalid_grants, 1);
  assert.equal(d.result().conflicting_writes, 1);
});
