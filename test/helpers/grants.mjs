// Independent finite oracle for literal, repo-relative path labels.
// No production overlap, authorization, lease view or conflict helpers.
const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
export function detector() {
  const invalid = new Set(),
    pairs = new Set(),
    revoked = new Set();
  let samples = 0,
    writes = 0,
    conflicting = 0;
  return {
    // Supplied by the test driver from ordered permission events, never
    // inferred from the implementation's current view of membership.
    permission(key, allowed) {
      if (!allowed) revoked.add(key);
    },
    observe(grants, write = null) {
      samples++;
      const active = grants.filter((g) => {
        const valid = g.valid && !revoked.has(g.key);
        if (!valid) invalid.add(g.key);
        return valid;
      });
      for (const [i, a] of active.entries())
        for (const b of active.slice(i + 1)) {
          if (
            a.repo === b.repo &&
            (a.mode === 'exclusive' || b.mode === 'exclusive') &&
            a.paths.some((x) => b.paths.some((y) => overlaps(x, y)))
          )
            pairs.add(JSON.stringify([a.key, b.key].sort()));
        }
      if (write) {
        writes++;
        const covering = active.filter((g) => g.repo === write.repo && g.paths.some((x) => overlaps(x, write.path)));
        if (covering.length !== 1 || covering[0].mode !== 'exclusive' || covering[0].key !== write.key) conflicting++;
      }
    },
    result: () => ({
      grant_samples: samples,
      invalid_grants: invalid.size,
      conflicting_grants: pairs.size,
      observed_writes: writes,
      conflicting_writes: conflicting,
    }),
  };
}
