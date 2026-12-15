// migrate-cohort-pairs-matched-by.js
//
// 2026-12-15: cohort_pairs.matched_by records which matcher made a pair. NULL = the
// original path (hemnet-targeted-match + cohort-create's exact join); 'registry' =
// cohort-registry-match.js, the second pass over the Hemnet ad registry. Lets the
// views reports compare or split the two.
//
// Idempotent (IF NOT EXISTS); safe to re-run. Run once on the droplet:
//   node migrate-cohort-pairs-matched-by.js

const { createClient } = require('./db');

async function run() {
  const client = createClient();
  await client.connect();
  await client.query('ALTER TABLE cohort_pairs ADD COLUMN IF NOT EXISTS matched_by TEXT');
  const r = await client.query(
    'SELECT COUNT(*)::int AS total, COUNT(matched_by)::int AS tagged FROM cohort_pairs');
  console.log(`cohort_pairs.matched_by ready: ${r.rows[0].total} rows, ${r.rows[0].tagged} tagged`);
  await client.end();
}

run().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
