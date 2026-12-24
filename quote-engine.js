/* =========================================================
   QUOTE ENGINE (v3 — real Master Sheet)

   Key rules, confirmed with Dee:
   - Reps never enter tonnage — the site shows what each vendor offers.
   - Quoted tonnage always follows the standard convention by size
     (1T/10YD, 2T/20YD, 3T/30YD, 4T/40YD), even if a vendor's real data
     would allow more. That gap is unbilled overage headroom, not shown.
     Exception: a row flagged exactTons (a Standard-rate vendor whose size
     cell packs a separate price per debris type, e.g. Patriot Waste --
     same price, different included tons for CnD vs. Mixed) shows and
     bills its own real tonnage instead, since that figure isn't headroom,
     it's the entire reason that debris variant has its own price line.
   - Rental period shown is whatever the vendor's data actually says —
     there's no equivalent fixed convention for days.
   - Markup order: (base price + vendor's delivery/fuel fees + 3.5% credit
     card processing fee on that subtotal) -> tax -> ÷0.74 (COGS), in that
     order, COGS last. The card fee applies no matter the pricing model or
     debris type — every dollar billed by a vendor gets it. Tax is now a
     real per-vendor rate straight from the sheet, not a placeholder.
   - A vendor's Fuel Surcharge can be a flat dollar fee, a percentage, or
     both. A percentage fee is computed against the container's base
     price only (haul + tonnage / rental price) — never delivery or other
     flat fees — per Dee's decision.
   - Overage rates (per-ton, per-day) get the same tax + card-fee + ÷0.74
     treatment as the base price, but NOT the delivery/fuel fees (those
     are one-time container fees, not per-unit).
   - Haul + Disposal is the one model where a rep can flex tonnage; the
     price recalculates live from the same per-ton rate used for overage.
   - Debris type ("cnd" / "mixed" / null-for-any) can split a single
     vendor+size into multiple priced variants (different Pricing Model
     rows, or a CnD Waste/Mixed Waste ton-rate override on an otherwise
     generic row). A generic (null) variant always matches any debris
     selection. When no debris type is selected, variants for the same
     vendor+city+size are grouped into one card with each price line
     labeled by debris type, instead of showing as separate, confusingly
     similar cards.
   - No cost/tax/margin breakdown is ever shown to a sales rep — just the
     final numbers.
   - Three pricing models never produce a *confirmed* price: "must_call_for_pricing"
     shows a suggested quote instead — computed the exact same way as the
     no-vendor-in-this-city estimate (state-average of real Standard rows
     for that size, +15%, taxed at the state's highest rate, ÷0.74) — so a
     rep has a number to quote immediately, with a clear note that it's an
     estimate and the vendor needs an actual call before the job is
     invoiced. "franchised" (the city can't be serviced at all — bold
     "can't help" notice, never a price, since quoting a job we're
     contractually unable to take would be actively wrong) and
     "do_not_price_quote" (a blacklisted vendor — hidden from sales
     entirely, visible to admin only as a warning) still never show a
     number. A single size within an otherwise-priceable Haul + Disposal
     vendor can also carry its own must-call notice (an "Available — call
     for pricing" cell) — same estimate treatment, scoped to just that size.
   - A row with no Pricing Model at all was dropped during data
     conversion — never reaches this engine, same as no vendor existing.
   - When there's no priced vendor in the exact searched city, the site
     does NOT fall back to showing real vendor prices from elsewhere in
     the state — that would misrepresent another city's actual vendor as
     if they were local. Instead it shows a computed state-average
     ESTIMATE per size (Standard-model rows in that state only, averaged,
     bumped 15%, taxed at the state's highest listed rate, ÷0.74, flat
     7-day rental) clearly labeled as an estimate, plus — separately, with
     no price attached — the name and phone number of a vendor in that
     state worth calling to check if they'll actually service the area.
   ========================================================= */

import {
  PRICING_RULES, ZIP3_TO_STATE, STANDARD_TONS_BY_SIZE,
  MARGIN_DIVISOR, CC_FEE_RATE, ESTIMATE_BUMP, ESTIMATE_RENTAL_DAYS, SIZES,
} from './data.js';

const PRICEABLE_MODELS = new Set(['standard', 'flat', 'haul_plus_disposal']);
// Shown as a bold notice on sales results when they occur in the exact
// searched city. "do_not_price_quote" is deliberately NOT in this set —
// sales never sees it at all, only admin does.
const NOTICE_MODELS = new Set(['must_call_for_pricing', 'franchised']);

// Debris ids that actual vendor data distinguishes today. Any other
// selection (any/blank) behaves like "show everything".
const DATA_BACKED_DEBRIS = new Set(['cnd', 'mixed']);

/** Zip matching is direct, not a two-step "zip -> one city -> city
 *  search": a handful of vendors share the same zip across several small
 *  towns in one flat-rate coverage group (found while building this --
 *  the same zip can legitimately belong to several rows with different
 *  city labels), so picking a single "winning" city would arbitrarily
 *  drop real, correctly-priced vendors. Instead this returns every row
 *  whose own zip list contains the searched zip, whatever city each one
 *  is filed under. Returns null (not []) when zero vendors list this zip
 *  at all, so the caller can fall through to the state estimate instead
 *  of showing an empty city match. */
function rowsForZip(zip) {
  const rows = PRICING_RULES.filter(r => r.zips && r.zips.includes(zip));
  return rows.length ? rows : null;
}

// ---------- Typo-tolerant city matching ----------
// Built once from PRICING_RULES and cached -- used both for the live
// as-you-type dropdown and the post-search "did you mean" fallback, so a
// misspelled or half-typed city doesn't just silently fall through to a
// generic state estimate.
let _cityIndex = null;
function cityIndex() {
  if (_cityIndex) return _cityIndex;
  const map = new Map();
  for (const r of PRICING_RULES) {
    if (!r.city) continue;
    const key = r.city.toLowerCase();
    if (!map.has(key)) map.set(key, { city: r.city, states: new Set() });
    if (r.state) map.get(key).states.add(r.state);
  }
  _cityIndex = [...map.values()].map(v => ({ city: v.city, states: [...v.states] }));
  return _cityIndex;
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/** Prefix matches (rep just hasn't finished typing) always win over fuzzy
 *  ones; fuzzy matches only fill remaining slots, scored by edit distance
 *  relative to the city's own length so a short name isn't swamped by
 *  loose matches. `state`, if given, narrows the pool first. */
export function citySuggestions(query, state, limit = 5) {
  const q = (query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  let pool = cityIndex();
  if (state) pool = pool.filter(c => c.states.includes(state));

  const seen = new Set();
  const results = [];
  for (const c of pool) {
    if (c.city.toLowerCase().startsWith(q)) { results.push({ ...c, dist: 0 }); seen.add(c.city); }
  }
  if (results.length < limit) {
    for (const c of pool) {
      if (seen.has(c.city)) continue;
      const dist = levenshtein(q, c.city.toLowerCase());
      if (dist <= Math.max(1, Math.floor(c.city.length / 3))) results.push({ ...c, dist });
    }
  }
  results.sort((a, b) => a.dist - b.dist || a.city.localeCompare(b.city));
  return results.slice(0, limit);
}

export function resolveZipState(raw) {
  const zip = (raw || '').trim();
  if (!/^\d{5}$/.test(zip)) return null;
  return ZIP3_TO_STATE[zip.slice(0, 3)] || null;
}

function includedTons(row) {
  if (row.pricingModel === 'flat') return null;
  // A row flagged exactTons carries a real, debris-type-specific tonnage
  // straight from the vendor's own cell (e.g. a Standard-rate vendor whose
  // CnD and Mixed lines include different tonnage at the same price) --
  // that figure IS the variant, so it's shown/billed as-is instead of
  // being floored to the fixed per-size convention below, which exists
  // only as a safety floor for vendors' single, undifferentiated number.
  if (row.exactTons) return row.rawTons ?? null;
  return STANDARD_TONS_BY_SIZE[row.size] ?? row.rawTons ?? null;
}

/** basePrice is what a percentage fuel surcharge is computed against.
 *  includeFees=false is used for overage rates, which skip delivery/fuel
 *  fees entirely but still get the card fee, tax, and margin divisor. */
function markup(basePrice, row, includeFees) {
  let fees = 0;
  if (includeFees) {
    const fuelPercentFee = (row.fuelSurchargePercent || 0) * basePrice;
    fees = (row.delivery || 0) + (row.fuelSurchargeFlat || 0) + fuelPercentFee;
  }
  const subtotal = basePrice + fees;
  const ccFee = subtotal * CC_FEE_RATE;
  const afterCcFee = subtotal + ccFee;
  const afterTax = afterCcFee * (1 + (row.taxRate || 0));
  return afterTax / MARGIN_DIVISOR;
}

/** Computes the full customer-facing quote for one pricing rule.
 *  overrideTons lets the haul+disposal adjuster recalculate live.
 *  Returns { noticeModel } instead of a price for the three models that
 *  don't have a real quote to compute. */
export function priceRule(row, overrideTons = null) {
  if (!PRICEABLE_MODELS.has(row.pricingModel)) {
    return {
      tons: null, rentalDays: null, total: null,
      tonOverage: null, dayOverage: null,
      isFlat: false, isHaulPlusDisposal: false,
      noticeModel: row.pricingModel,
    };
  }

  const tons = row.pricingModel === 'haul_plus_disposal'
    ? (overrideTons ?? STANDARD_TONS_BY_SIZE[row.size] ?? 1)
    : includedTons(row);

  let basePrice;
  if (row.pricingModel === 'haul_plus_disposal') {
    basePrice = (row.haulRate || 0) + (row.perTon || 0) * tons;
  } else {
    basePrice = row.price || 0;
  }
  // A "One Time Mixed/CnD Charge" adjusts the base price itself for that
  // one debris variant -- computed here (not baked in at conversion time)
  // so it's correct even for Haul + Disposal, where the base price
  // changes live as the rep adjusts tons.
  if (row.oneTimePercent) {
    basePrice *= (1 + row.oneTimePercent);
  } else if (row.oneTimeFlat) {
    basePrice += row.oneTimeFlat;
  }

  const total = markup(basePrice, row, true);

  const tonOverageRaw = row.pricingModel === 'haul_plus_disposal' ? row.perTon : row.tonOverageRate;
  const tonOverage = tonOverageRaw != null ? markup(tonOverageRaw, row, false) : null;

  // A real per-day rate wins when the vendor has one. Otherwise, for the
  // ~620 vendors that only list a per-week overage, prorate it to a
  // daily-equivalent (Dee's call -- reps need *some* number for a job
  // that runs long, even an approximate one) rather than leaving it
  // blank. Flagged so the UI can label it as prorated, not the vendor's
  // literal daily rate.
  const dayOverageIsProrated = row.dayOverageRate == null && row.weekOverageRate != null;
  const dayOverageRaw = row.dayOverageRate != null ? row.dayOverageRate
    : (row.weekOverageRate != null ? row.weekOverageRate / 7 : null);
  const dayOverage = dayOverageRaw != null ? markup(dayOverageRaw, row, false) : null;

  return {
    tons,
    rentalDays: row.rentalDays,
    total,
    tonOverage,
    dayOverage,
    dayOverageIsProrated,
    isFlat: row.pricingModel === 'flat',
    isHaulPlusDisposal: row.pricingModel === 'haul_plus_disposal',
  };
}

/** No debris selected (or a type the data doesn't back yet) -- show
 *  everything, grouped for distinction. A data-backed selection ('cnd' /
 *  'mixed') keeps exact matches, PLUS generic (debrisType null) rows only
 *  for vendor+size groups that have no specific match at all -- once a
 *  vendor has a real cnd-specific price, its generic fallback price
 *  would just be a confusing, less-accurate second number for that same
 *  debris type, so it's dropped rather than shown alongside. */
function filterByDebris(rows, debrisId) {
  if (!debrisId || !DATA_BACKED_DEBRIS.has(debrisId)) return rows;
  const groupKey = r => [r.vendor, r.city, r.state, r.size].join('|');
  const hasSpecificMatch = new Set(
    rows.filter(r => r.debrisType === debrisId).map(groupKey)
  );
  return rows.filter(r => {
    if (r.debrisType === debrisId) return true;
    if (r.debrisType != null) return false; // a different specific type
    return !hasSpecificMatch.has(groupKey(r)); // generic -- only if no specific match exists
  });
}

/** Groups same vendor+city+state+size rows into one card when more than
 *  one debris variant exists, so the sales rep sees one vendor entry with
 *  labeled price lines instead of confusingly similar duplicate cards. */
function groupForDisplay(items) {
  const order = [];
  const groups = new Map();
  for (const item of items) {
    const key = [item.row.vendor, item.row.city, item.row.state, item.row.size].join('|');
    if (!groups.has(key)) { groups.set(key, []); order.push(key); }
    groups.get(key).push(item);
  }
  return order.map(key => {
    const variants = groups.get(key);
    return variants.length > 1 ? { variants } : { single: variants[0] };
  });
}

/** Highest price first, cheapest last -- Dee's call, so a rep sees the
 *  top of the range before the bottom. A grouped (multi-debris) card has
 *  no single total of its own, so it sorts by its highest-priced variant. */
function sortByPriceDesc(results) {
  const keyOf = (entry) => entry.single
    ? entry.single.price.total
    : Math.max(...entry.variants.map(v => v.price.total));
  results.sort((a, b) => keyOf(b) - keyOf(a));
  return results;
}

/** Notices (must-call / franchised, including a single Haul + Disposal
 *  size that's must-call on its own) drawn from a candidate row pool --
 *  the same pool used for priced results, whether that came from a
 *  city/state match or a direct zip match. Filtered to the selected size
 *  (if any). Franchised notices are deduped one per vendor (no price ever
 *  applies, so repeating per size adds nothing); must-call notices are
 *  deduped per vendor+size, since each size carries its own suggested
 *  price below. */
function noticesFromRows(candidateRows, size) {
  let rows = candidateRows.filter(r => NOTICE_MODELS.has(r.pricingModel));
  if (size && size !== 'any') {
    rows = rows.filter(r => String(r.size) === String(size));
  }
  const seen = new Set();
  const deduped = rows.filter(r => {
    const key = r.pricingModel === 'franchised'
      ? r.vendor + '|' + r.pricingModel
      : r.vendor + '|' + r.pricingModel + '|' + r.size;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return deduped.map(r => ({
    ...r,
    estimate: r.pricingModel === 'must_call_for_pricing' ? estimateForSize(r.state, r.size) : null,
  }));
}

/** Standard-model rows in a state, one per unique vendor+city+size so a
 *  vendor with multiple debris variants isn't weighted more than once. */
function standardRowsForState(state) {
  const seen = new Set();
  return PRICING_RULES.filter(r => {
    if (r.state !== state || r.pricingModel !== 'standard') return false;
    const key = [r.vendor, r.city, r.size].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One size's state-average estimate: average of real Standard-model base
 *  prices in that state for that size, bumped 15%, taxed at the state's
 *  highest listed rate, ÷0.74. No card fee (this isn't a real vendor
 *  transaction). Also estimates a ton-overage rate the same way (average
 *  of real rows that actually have one, same bump+tax+margin treatment,
 *  since it's still a dollar figure being quoted) and a rental period
 *  (a plain average of real rows' rental days, rounded down -- a day
 *  count isn't a price, so no bump/tax/margin applies, and rounding down
 *  is the conservative direction: better to undersell the rental window
 *  than promise more days than a real vendor might actually give).
 *  Returns null if the state has no Standard rows for that size at all --
 *  no data to average means no estimate, rather than a guess. Backs both
 *  the "no vendor in this city at all" fallback and the suggested price
 *  shown alongside a "must call for pricing" vendor -- same algorithm
 *  either way, per Dee's call. */
function estimateForSize(state, size) {
  const sizeRows = standardRowsForState(state).filter(r => r.size === size && r.price != null);
  if (!sizeRows.length) return null;
  const highestTax = Math.max(...PRICING_RULES.filter(r => r.state === state).map(r => r.taxRate || 0));
  const avg = sizeRows.reduce((sum, r) => sum + r.price, 0) / sizeRows.length;
  const bumped = avg * ESTIMATE_BUMP;
  const total = (bumped * (1 + highestTax)) / MARGIN_DIVISOR;

  const tonRows = sizeRows.filter(r => r.tonOverageRate != null);
  let tonOverage = null;
  if (tonRows.length) {
    const tonAvg = tonRows.reduce((sum, r) => sum + r.tonOverageRate, 0) / tonRows.length;
    tonOverage = (tonAvg * ESTIMATE_BUMP * (1 + highestTax)) / MARGIN_DIVISOR;
  }

  const dayRows = sizeRows.filter(r => r.rentalDays != null);
  const rentalDays = dayRows.length
    ? Math.floor(dayRows.reduce((sum, r) => sum + r.rentalDays, 0) / dayRows.length)
    : ESTIMATE_RENTAL_DAYS;
  return { size, total, tonOverage, rentalDays, sampleSize: sizeRows.length };
}

function stateEstimates(state) {
  return SIZES.map(size => estimateForSize(state, size)).filter(Boolean);
}

/** Best-effort "someone to call and check" suggestion -- name and phone
 *  only, never a price. There's no zip/lat-long geocoding wired in yet,
 *  so "nearby" is necessarily approximate: any vendor in the same state
 *  with a phone number on file, not a true distance calculation. */
function vendorsToCall(state, size) {
  const seen = new Set();
  const candidates = PRICING_RULES.filter(r => {
    if (r.state !== state || !r.phone || seen.has(r.vendor)) return false;
    if (size && size !== 'any' && r.size !== Number(size)) return false;
    seen.add(r.vendor);
    return true;
  });
  return candidates.slice(0, 2).map(r => ({ vendor: r.vendor, phone: r.phone, city: r.city }));
}

/** Admin search — direct substring/exact match on city, state, and/or
 *  vendor name, no location fallback logic (that's a sales-flow concept).
 *  Never grouped — admin wants every raw row visible, debris variants
 *  included. */
export function searchAdmin({ cityRaw, stateRaw, vendorRaw }) {
  const city = (cityRaw || '').trim().toLowerCase();
  const state = (stateRaw || '').trim().toUpperCase();
  const vendor = (vendorRaw || '').trim().toLowerCase();
  if (!city && !state && !vendor) return [];
  return PRICING_RULES
    .filter(r => (!city || r.city?.toLowerCase().includes(city)) &&
                 (!state || r.state === state) &&
                 (!vendor || r.vendor?.toLowerCase().includes(vendor)))
    .map(row => ({ row, price: priceRule(row) }));
}

/** filters = { zipRaw, cityRaw, stateRaw, size, debrisId } */
export function getQuotes(filters) {
  const zipEntered = (filters.zipRaw || '').trim();
  const cityState = { city: (filters.cityRaw || '').trim(), state: (filters.stateRaw || '').trim().toUpperCase() };
  const hasCityState = !!(cityState.city || cityState.state);
  const hasLocation = hasCityState || !!zipEntered;

  if (!hasLocation) {
    return { hasLocation: false, tier: null, results: [], note: '', cityNotices: [], estimates: [], callVendors: [], didYouMean: [] };
  }

  let note = '';
  let candidateRows;   // every row (any pricing model) "in" this search, before size/debris filtering
  let fallbackState;   // state to run the estimate tier against if candidateRows has nothing priceable
  let didYouMean = [];  // typo suggestions -- only populated when a typed city matched zero rows at all

  if (hasCityState) {
    // City-only matching, same as always -- state disambiguates a
    // same-named city in another state when given, isn't required.
    // State alone with no city goes straight to the state estimate,
    // same as before (a bare state pick was never treated as "show
    // every vendor in the state" here).
    candidateRows = cityState.city
      ? (cityState.state
          ? PRICING_RULES.filter(r => r.city?.toLowerCase() === cityState.city.toLowerCase() && r.state === cityState.state)
          : PRICING_RULES.filter(r => r.city?.toLowerCase() === cityState.city.toLowerCase()))
      : [];
    fallbackState = cityState.state || null;
    if (cityState.city && candidateRows.length === 0) {
      didYouMean = citySuggestions(cityState.city, cityState.state || null, 3);
    }
  } else {
    // Zip search: match directly against every row's own zip list first
    // (see rowsForZip for why this isn't a two-step "resolve to one
    // city" lookup). Only when literally no vendor lists this zip does
    // it fall back to the lightweight zip-prefix -> state table, purely
    // to know which state's estimate to show.
    if (!/^\d{5}$/.test(zipEntered)) {
      note = `That doesn\u2019t look like a valid US zip \u2014 try a city and state instead.`;
      candidateRows = [];
      fallbackState = null;
    } else {
      const zipRows = rowsForZip(zipEntered);
      if (zipRows) {
        candidateRows = zipRows;
        fallbackState = zipRows[0].state;
      } else {
        candidateRows = [];
        fallbackState = resolveZipState(zipEntered);
        if (!fallbackState) {
          note = `${zipEntered} doesn\u2019t match a known US zip prefix \u2014 try a city and state instead.`;
        }
      }
    }
  }

  const cityNotices = noticesFromRows(candidateRows, filters.size);

  let priceableRows = candidateRows.filter(r => PRICEABLE_MODELS.has(r.pricingModel));
  if (filters.size && filters.size !== 'any') {
    priceableRows = priceableRows.filter(r => String(r.size) === String(filters.size));
  }
  priceableRows = filterByDebris(priceableRows, filters.debrisId);

  if (priceableRows.length) {
    const items = priceableRows.map(row => ({ row, price: priceRule(row) }));
    return {
      hasLocation: true, tier: 'city', note,
      results: sortByPriceDesc(groupForDisplay(items)), cityNotices, estimates: [], callVendors: [], didYouMean,
    };
  }

  // A "must call for pricing" vendor already carries its own suggested
  // quote and its own name/number to call -- showing the generic
  // faceless state estimate and "someone to call" block underneath it
  // would just repeat the same number and suggest a second, vaguer
  // vendor to call instead of the specific one already on screen.
  const hasMustCallNotice = cityNotices.some(n => n.pricingModel === 'must_call_for_pricing');
  if (hasMustCallNotice) {
    return { hasLocation: true, tier: 'city', note, results: [], cityNotices, estimates: [], callVendors: [], didYouMean };
  }

  // No priced vendor in the exact city/zip -- a state-average estimate,
  // not another city's real vendor prices standing in for this one.
  if (!fallbackState) {
    return { hasLocation: true, tier: 'none', note, results: [], cityNotices, estimates: [], callVendors: [], didYouMean };
  }
  let estimates = stateEstimates(fallbackState);
  if (filters.size && filters.size !== 'any') {
    estimates = estimates.filter(e => String(e.size) === String(filters.size));
  }
  const callVendors = vendorsToCall(fallbackState, filters.size);

  return {
    hasLocation: true,
    tier: 'estimate',
    note,
    results: [],
    cityNotices,
    estimates,
    callVendors,
    didYouMean,
  };
}

export function money(n) {
  if (n == null) return '\u2014';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
}
