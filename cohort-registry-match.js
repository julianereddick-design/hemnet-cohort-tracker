// cohort-registry-match.js — second-pass matcher for a cohort's unmatched Booli homes,
// using our own Hemnet ad registry (hemnet_ad_registry, filled by the daily ad walk)
// instead of a live Hemnet search.
//
// Why (found 2026-12-15): of the Booli homes hemnet-targeted-match left unmatched in
// W47-W50, 75-89% had a Hemnet twin in the registry; ~230 paid/free twins published
// within 7 days of the Booli listing were missed in W49-W50 alone (vs 431 matched).
// A replay of the live search on 40 of them: 22 matched when re-run days later (the
// Hemnet ad was not yet in search at Mon 03:00 — the match runs once, never retries),
// 9 were filtered out (half rooms rounded, price moved >5%, type mapping), 2 fell off
// the single page read, 1 differed only by floor text ("Borgargatan 8, 0,5 tr.").
// cohort-create's exact street + postcode join then drops some that did match.
//
// What it does, for one cohort (default: the latest):
//   1. takes the cohort's cohort_unmatched rows (Booli for-sale homes with no pair)
//   2. finds registry ads at the same normalised street in the same municipality,
//      published (or first seen) within ±7 days of the Booli listing, paid or free
//      package (aggregated/teaser/new-build never: no view counter or not a resale)
//   3. keeps candidates whose price (±15%), rooms (±1) and living area (±15%) agree
//      where both sides have them; more than one survivor = ambiguous, skipped
//   4. fetches the Hemnet ad: must be live, for sale, with a view counter, and the
//      same postcode as Booli when both carry one
//   5. fetches the Booli ad for a same-moment view count, then (unless --dry-run)
//      writes hemnet_listingv2, the cohort_pairs row with matched_by='registry',
//      a day-0 cohort_daily_views row, and removes the cohort_unmatched row.
//
// Runs after cohort-create (Mon) so the spot-check gate samples these pairs too, and
// again mid-week to pick up Hemnet ads published after Monday. A late-joining pair's
// day-0 reading is simply later; the views measure leaves the day-0 step out anyway
// and dates ages from booli_listed.
//
//   node cohort-registry-match.js [--cohort 2026-W50] [--dry-run] [--limit N] [--out file.json]
//   (no --cohort: the latest two cohorts; --out writes file-<cohort>.json per cohort)
//   node cohort-registry-match.js --smoke
//
// Needs migrate-cohort-pairs-matched-by.js run once (adds cohort_pairs.matched_by).

'use strict';

const fs = require('fs');
const { runJob } = require('./cron-wrapper');
const { fetchDetail } = require('./lib/hemnet-fetch');
const { fetchBooliDetail } = require('./lib/booli-fetch');

const PAID_OR_FREE = ['BASIC', 'PLUS', 'PREMIUM', 'MAX', 'MINIMAL'];
const DATE_WINDOW_DAYS = 7;
const PRICE_TOL = 0.15;
const AREA_TOL = 0.15;
const ROOMS_TOL = 1;
const CONCURRENCY = 6;
const DAY_MS = 86400000;

// ---------------------------------------------------------------
// Pure helpers (smoke-tested)
// ---------------------------------------------------------------

// Street key both sites agree on: lower case, floor / flat / entrance text after a
// comma dropped ("Borgargatan 8, 0,5 tr." -> "borgargatan 8"), "lgh 1102" and
// "3 tr" dropped, "5 A" joined to "5a".
function normStreet(s) {
  if (s == null) return '';
  let x = String(s).toLowerCase().trim();
  x = x.split(',')[0];
  x = x.replace(/\blgh\.?\s*\d+\b/g, ' ')
       .replace(/\b\d+([.,]\d+)?\s*tr\b\.?/g, ' ')
       .replace(/\b(nb|bv|ög|öv)\b\.?/g, ' ');
  x = x.replace(/[.]/g, ' ').replace(/\s+/g, ' ').trim();
  x = x.replace(/(\d)\s+([a-zåäö])$/, '$1$2');
  return x;
}

// Booli says 'Järfälla', the registry 'Järfälla' or the genitive 'Mölndals'.
function normMuni(s) {
  return String(s || '').toLowerCase().replace(/\s+kommun$/, '').trim();
}
function sameMuni(a, b) {
  const x = normMuni(a);
  const y = normMuni(b);
  return x !== '' && (x === y || x + 's' === y || y + 's' === x);
}

const within = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(a, b);
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// Why a registry ad cannot be this Booli home, or null if it can.
function rejectReason(booli, ad) {
  if (!PAID_OR_FREE.includes(ad.package)) return 'package';
  if (ad.new_construction || ad.project_id != null || ad.ad_class === 'newbuild') return 'new-build';
  const listed = new Date(booli.listed).getTime();
  const dates = [ad.published_at, ad.first_seen].filter(Boolean).map(d => new Date(d).getTime());
  if (!dates.some(d => Math.abs(d - listed) <= DATE_WINDOW_DAYS * DAY_MS)) return 'date';
  const bp = num(booli.price), hp = num(ad.asking_price);
  if (bp && hp && !within(bp, hp, PRICE_TOL)) return 'price';
  const br = num(booli.rooms), hr = num(ad.rooms);
  if (br != null && hr != null && Math.abs(br - hr) > ROOMS_TOL) return 'rooms';
  const ba = num(booli.living_area), ha = num(ad.living_area);
  if (ba && ha && !within(ba, ha, AREA_TOL)) return 'area';
  return null;
}

// The one registry ad this Booli home matches, or a reason it has none.
function pickCandidate(booli, byStreet) {
  const ads = (byStreet.get(normStreet(booli.title || booli.street_address)) || [])
    .filter(ad => sameMuni(booli.municipality, ad.kommun));
  if (!ads.length) return { reason: 'not-in-registry' };
  const ok = ads.filter(ad => !rejectReason(booli, ad));
  if (!ok.length) return { reason: 'rejected:' + rejectReason(booli, ads[0]) };
  const ids = [...new Set(ok.map(ad => String(ad.hemnet_id)))];
  if (ids.length > 1) return { reason: 'ambiguous', ids };
  return { ad: ok[0] };
}

const normPostcode = (p) => (p == null ? null : String(p).replace(/\s+/g, ''));

// Checks on the fetched Hemnet ad; null = good to pair.
//
// Postcodes: the two sites often disagree for the same home (W50 dry run: 51 of 87
// candidates, same street, same price, same package — 41767 vs 41766, 26038 vs
// 25470). So a postcode mismatch only blocks when the asking prices don't also agree
// within 2%; same street + municipality + price is the same home, while a mismatch
// with a different price could be another flat in the building.
const POSTCODE_PRICE_TOL = 0.02;
function detailReason(booli, listing) {
  if (listing.isUpcoming) return 'hemnet-upcoming';
  if (listing.activePackage === 'AGGREGATED') return 'aggregated';
  if (listing.timesViewed == null) return 'no-view-counter';
  const hp = normPostcode(listing.postCode), bp = normPostcode(booli.postcode);
  if (hp && bp && hp !== bp) {
    const a = num(booli.price), b = num(listing.askingPrice);
    if (!(a && b && within(a, b, POSTCODE_PRICE_TOL))) return 'postcode-mismatch';
  }
  return null;
}

function parseArgs(argv) {
  const out = { cohort: null, dryRun: false, limit: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--cohort') out.cohort = argv[++i];
    else if (a.startsWith('--cohort=')) out.cohort = a.slice(9);
    else if (a === '--limit') out.limit = parseInt(argv[++i], 10) || null;
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

// ---------------------------------------------------------------
// Writes — same column handling as hemnet-targeted-match.js (UPDATE every row for
// the id, else INSERT with its NOT NULL defaults; package columns separately).
// ---------------------------------------------------------------

async function upsertHemnet(client, listing) {
  const muni = listing.municipality && listing.municipality.fullName
    ? listing.municipality.fullName.replace(/\s+kommun$/i, '') : null;
  const county = listing.county && listing.county.fullName
    ? listing.county.fullName.replace(/\s+län$/i, '') : null;
  const upd = await client.query(
    `UPDATE hemnet_listingv2
        SET times_viewed = $1, is_active = true, is_pre_market = false,
            street_address = $2, postcode = $3, municipality = $4, county = $5,
            listed = to_timestamp($6)::date
      WHERE hemnet_id = $7`,
    [listing.timesViewed, listing.streetAddress, listing.postCode, muni, county,
      listing.publishedAt, listing.id]);
  if (upd.rowCount === 0) {
    await client.query(
      `INSERT INTO hemnet_listingv2
         (id, hemnet_id, url, listed, crawled, type, status, title,
          street_address, district, city, municipality, county, postcode,
          price, currency, housing_form, tenure, amenities, construction_year,
          is_active, is_pre_market, images, times_viewed)
       VALUES (nextval('hemnet_listingv2_id_seq'), $1, $2, to_timestamp($3)::date,
          NOW(), '', '', $4, $4, '', '', $5, $6, $7,
          0, 'SEK', '', '', '', '', true, false, 0, $8)`,
      [listing.id, `https://www.hemnet.se/bostad/${listing.id}`, listing.publishedAt,
        listing.streetAddress, muni, county, listing.postCode, listing.timesViewed]);
  }
  await client.query(
    `UPDATE hemnet_listingv2
        SET active_package = $1, is_teaser = $2, listing_typename = $3,
            is_project = $4, is_project_unit = $5, format_seen_at = NOW()
      WHERE hemnet_id = $6`,
    [listing.activePackage, listing.isTeaser, listing.typename,
      listing.isProject, listing.isProjectUnit, listing.id]);
}

async function writePair(client, cohortId, booli, listing, booliViews, today) {
  await client.query('BEGIN');
  try {
    await upsertHemnet(client, listing);
    const ins = await client.query(
      `INSERT INTO cohort_pairs
         (cohort_id, booli_id, hemnet_id, street_address, postcode, municipality, county,
          booli_listed, hemnet_listed, booli_views_day0, hemnet_views_day0, matched_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9)::date, $10, $11, 'registry')
       ON CONFLICT (cohort_id, booli_id, hemnet_id) DO NOTHING
       RETURNING id`,
      [cohortId, booli.booli_id, listing.id, booli.title, booli.postcode, booli.municipality,
        String(booli.county || '').replace(/\s+län$/i, ''), booli.listed, listing.publishedAt,
        booliViews, listing.timesViewed]);
    if (ins.rows.length) {
      await client.query(
        `INSERT INTO cohort_daily_views (pair_id, date, booli_views, hemnet_views)
         VALUES ($1, $2, $3, $4) ON CONFLICT (pair_id, date) DO NOTHING`,
        [ins.rows[0].id, today, booliViews, listing.timesViewed]);
      await client.query('DELETE FROM cohort_unmatched WHERE cohort_id = $1 AND booli_id = $2',
        [cohortId, booli.booli_id]);
    }
    await client.query('COMMIT');
    return ins.rows.length > 0;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

// ---------------------------------------------------------------
// main
// ---------------------------------------------------------------

// Default: the latest cohort AND the one before it. A Booli home listed late in a week
// can go for sale on Hemnet up to 7 days later, i.e. after that week's Thursday run;
// the next Monday's run still catches it in its own (previous) cohort.
async function main(client, log) {
  const args = parseArgs(process.argv.slice(2));
  const cohortIds = args.cohort ? [args.cohort]
    : (await client.query('SELECT cohort_id FROM cohorts ORDER BY week_start DESC LIMIT 2')).rows.map(r => r.cohort_id);
  const perCohort = [];
  for (const id of cohortIds) perCohort.push(await matchCohort(client, log, id, args));
  return {
    dryRun: args.dryRun,
    paired: perCohort.reduce((a, s) => a + s.paired, 0),
    candidates: perCohort.reduce((a, s) => a + s.candidates, 0),
    fetchErrors: perCohort.reduce((a, s) => a + s.fetchErrors, 0),
    perCohort,
  };
}

async function matchCohort(client, log, cohortId, args) {
  const { week_start: weekStart } = (await client.query(
    'SELECT week_start::text FROM cohorts WHERE cohort_id = $1', [cohortId])).rows[0] || {};
  if (!weekStart) throw new Error(`unknown cohort ${cohortId}`);

  // Unmatched Booli homes, with the fields the plausibility checks need. A Booli or
  // Hemnet ad already in a live pair (any cohort) is never paired twice.
  let homes = (await client.query(
    `SELECT DISTINCT ON (u.booli_id) u.booli_id, b.title, b.street_address, b.postcode,
            b.municipality, b.county, b.listed::text AS listed, b.url,
            b.price, b.rooms, b.living_area
       FROM cohort_unmatched u
       JOIN booli_listing b ON b.booli_id = u.booli_id
      WHERE u.cohort_id = $1
        AND NOT EXISTS (SELECT 1 FROM cohort_pairs p WHERE p.booli_id = u.booli_id AND p.removed_at IS NULL)
      ORDER BY u.booli_id, b.crawled DESC`, [cohortId])).rows;
  if (args.limit) homes = homes.slice(0, args.limit);

  const registry = (await client.query(
    `SELECT r.hemnet_id::text, r.street_address, r.kommun, r.package, r.ad_class, r.tier,
            r.asking_price, r.rooms, r.living_area, r.published_at, r.first_seen,
            r.new_construction, r.project_id
       FROM hemnet_ad_registry r
      WHERE r.last_seen >= $1::date - 14
        AND NOT EXISTS (SELECT 1 FROM cohort_pairs p WHERE p.hemnet_id = r.hemnet_id AND p.removed_at IS NULL)`,
    [weekStart])).rows;
  const byStreet = new Map();
  for (const ad of registry) {
    const k = normStreet(ad.street_address);
    if (!byStreet.has(k)) byStreet.set(k, []);
    byStreet.get(k).push(ad);
  }
  log('INFO', `cohort=${cohortId} unmatched=${homes.length} registry ads=${registry.length} dryRun=${args.dryRun}`);

  const summary = {
    cohortId, dryRun: args.dryRun, unmatched: homes.length, candidates: 0, paired: 0,
    reasons: {}, fetchErrors: 0, durationMs: 0,
  };
  const count = (r) => { summary.reasons[r] = (summary.reasons[r] || 0) + 1; };
  const usedHemnet = new Set();
  const results = [];
  const rejects = [];
  const today = new Date().toISOString().slice(0, 10);
  const start = Date.now();

  const queue = [];
  for (const b of homes) {
    const pick = pickCandidate(b, byStreet);
    if (pick.ad) queue.push({ b, ad: pick.ad }); else count(pick.reason);
  }
  summary.candidates = queue.length;

  async function worker() {
    while (queue.length) {
      const { b, ad } = queue.shift();
      const row = { booli_id: b.booli_id, booli_street: b.title, muni: b.municipality, booli_listed: b.listed,
        booli_price: num(b.price), hemnet_id: ad.hemnet_id, hemnet_street: ad.street_address,
        hemnet_price: num(ad.asking_price), package: ad.package, booli_url: b.url,
        hemnet_url: `https://www.hemnet.se/bostad/${ad.hemnet_id}` };
      try {
        if (usedHemnet.has(ad.hemnet_id)) { count('hemnet-already-used'); continue; }
        const d = await fetchDetail(ad.hemnet_id, { logger: log });
        if (d.status !== 'active') { count('hemnet-inactive'); continue; }
        const why = detailReason(b, d.listing);
        if (why) {
          count(why);
          rejects.push(Object.assign({}, row, { reason: why, booli_postcode: b.postcode,
            hemnet_postcode: d.listing.postCode, hemnet_street_now: d.listing.streetAddress }));
          continue;
        }
        const bd = await fetchBooliDetail(b.url, { logger: log });
        if (bd.status !== 'active') { count('booli-inactive'); continue; }
        if (usedHemnet.has(ad.hemnet_id)) { count('hemnet-already-used'); continue; }
        usedHemnet.add(ad.hemnet_id);
        row.hemnet_views = d.listing.timesViewed;
        row.booli_views = bd.listing.timesViewed;
        row.hemnet_package_now = d.listing.activePackage;
        row.postcode = b.postcode;
        if (!args.dryRun) {
          const ok = await writePair(client, cohortId, b, d.listing, bd.listing.timesViewed ?? 0, today);
          if (!ok) { count('pair-exists'); continue; }
        }
        summary.paired++;
        results.push(row);
        log('INFO', `pair booli_id=${b.booli_id} "${b.title}" -> hemnet_id=${ad.hemnet_id} "${ad.street_address}" ${ad.package}`);
      } catch (err) {
        summary.fetchErrors++;
        log('WARN', `failed booli_id=${b.booli_id} hemnet_id=${ad.hemnet_id}: ${err && err.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  summary.durationMs = Date.now() - start;
  if (args.out) fs.writeFileSync(args.out.replace(/(\.json)?$/, `-${cohortId}.json`), JSON.stringify({ summary, results, rejects }, null, 1));
  log('INFO', `Final: ${JSON.stringify(summary)}`);
  return summary;
}

function validate(summary) {
  if (summary.candidates > 20 && summary.fetchErrors / summary.candidates > 0.2) {
    return `high fetch error rate: ${summary.fetchErrors}/${summary.candidates}`;
  }
  return null;
}

// ---------------------------------------------------------------
// --smoke (offline)
// ---------------------------------------------------------------

if (process.argv.includes('--smoke')) {
  const assert = require('assert');
  let pass = 0, fail = 0;
  const check = (name, fn) => { try { fn(); pass++; } catch (e) { fail++; console.error(`SMOKE FAIL [${name}]: ${e.message}`); } };

  check('street: floor text after comma dropped', () => {
    assert.strictEqual(normStreet('Borgargatan 8, 0,5 tr.'), 'borgargatan 8');
    assert.strictEqual(normStreet('Borgargatan 8'), 'borgargatan 8');
  });
  check('street: lgh and tr dropped, entrance letter joined', () => {
    assert.strictEqual(normStreet('Storgatan 5 A lgh 1102'), 'storgatan 5a');
    assert.strictEqual(normStreet('Storgatan 5A 3 tr'), 'storgatan 5a');
    assert.strictEqual(normStreet('Sivs Gränd 1A'), normStreet('Sivs gränd 1A'));
  });
  check('street: different numbers stay different', () => {
    assert.notStrictEqual(normStreet('Storgatan 5'), normStreet('Storgatan 15'));
  });
  check('muni: genitive form matches', () => {
    assert.ok(sameMuni('Mölndal', 'Mölndals'));
    assert.ok(sameMuni('Järfälla', 'Järfälla'));
    assert.ok(!sameMuni('Lund', 'Lunds-x'));
  });

  const booli = { booli_id: 1, title: 'Storgatan 5', municipality: 'Lund', listed: '2026-12-08',
    price: 2000000, rooms: 2.5, living_area: 60, postcode: '222 22' };
  const ad = (o = {}) => Object.assign({ hemnet_id: '22100000', street_address: 'Storgatan 5, 2 tr',
    kommun: 'Lunds', package: 'PREMIUM', asking_price: 2150000, rooms: 2.5, living_area: 62,
    published_at: '2026-12-10T08:00:00Z', first_seen: '2026-12-11' }, o);
  const idx = (ads) => { const m = new Map(); for (const a of ads) { const k = normStreet(a.street_address); (m.get(k) || m.set(k, []).get(k)).push(a); } return m; };

  check('pick: plausible twin found despite floor text and +7.5% price', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad()])).ad.hemnet_id, '22100000');
  });
  check('pick: aggregated / teaser never', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad({ package: 'AGGREGATED' })])).reason, 'rejected:package');
  });
  check('pick: price off by >15% rejected', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad({ asking_price: 2600000 })])).reason, 'rejected:price');
  });
  check('pick: published long ago but first seen this week (relist) still counts by first_seen', () => {
    assert.ok(pickCandidate(booli, idx([ad({ published_at: '2026-10-01', first_seen: '2026-12-09' })])).ad);
  });
  check('pick: both dates outside ±7 days rejected', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad({ published_at: '2026-10-01', first_seen: '2026-10-02' })])).reason, 'rejected:date');
  });
  check('pick: two distinct ads at the address = ambiguous', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad(), ad({ hemnet_id: '22100001' })])).reason, 'ambiguous');
  });
  check('pick: other municipality ignored', () => {
    assert.strictEqual(pickCandidate(booli, idx([ad({ kommun: 'Malmö' })])).reason, 'not-in-registry');
  });
  check('detail: postcode mismatch blocks unless prices agree, missing postcode allowed', () => {
    const l = { isUpcoming: false, activePackage: 'PREMIUM', timesViewed: 10, postCode: '22233', askingPrice: 2150000 };
    assert.strictEqual(detailReason(booli, l), 'postcode-mismatch');
    assert.strictEqual(detailReason(booli, Object.assign({}, l, { askingPrice: 2000000 })), null);
    assert.strictEqual(detailReason(booli, Object.assign({}, l, { askingPrice: null })), 'postcode-mismatch');
    assert.strictEqual(detailReason(booli, Object.assign({}, l, { postCode: '22222' })), null);
    assert.strictEqual(detailReason(booli, Object.assign({}, l, { postCode: null })), null);
    assert.strictEqual(detailReason(booli, Object.assign({}, l, { timesViewed: null })), 'no-view-counter');
  });
  check('args', () => {
    assert.deepStrictEqual(parseArgs(['--cohort', '2026-W50', '--dry-run', '--limit', '5']),
      { cohort: '2026-W50', dryRun: true, limit: 5, out: null });
  });

  console.log(`smoke: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}

module.exports = { main, normStreet, sameMuni, pickCandidate, rejectReason, detailReason };

if (require.main === module) runJob({ scriptName: 'cohort-registry-match', main, validate });
