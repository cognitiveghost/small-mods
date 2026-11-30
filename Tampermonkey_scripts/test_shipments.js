// Self-check for order-number matching. Run: node test_shipments.js
const assert = require('assert');
const { matchOrders, parseOrderNumber } = require('./WooCommerce Order Shipment Creator-1.0.user.js');

// Real shape from lidagreen.co.uk: displayed number and post id are INDEPENDENT
// sequences — #UK10861 lives at ?id=14157, not ?id=10861.
// Row text is taken verbatim from the live grid: the customer name follows the
// number after a SINGLE space. An earlier fixture used bare '#UK10861' and was
// clean enough to hide a parsing bug that broke every match on the real page.
const RAW = [
    ['#UK10861 Tatiana Silva',    '14157'],
    ['#UK10860 Rahela Bodea',     '14156'],
    ['#UK10859 Danuta Smoliniec', '14154'],
];
const rows = RAW.map(([text, id]) => ({ label: parseOrderNumber(text), id, url: 'u' + id }));
const ids = (r) => r.found.map((f) => f.id);

let r;

// Parsing must isolate the number and drop the name.
assert.strictEqual(parseOrderNumber('#UK10861 Tatiana Silva'), 'UK10861');
assert.strictEqual(parseOrderNumber('#43075 Ivana Sorace'), '43075');
assert.strictEqual(parseOrderNumber('  #UK-10861  Ann Lee '), 'UK-10861');
assert.strictEqual(parseOrderNumber(''), '');
assert.strictEqual(parseOrderNumber('   '), '');
assert.deepStrictEqual(rows.map((r) => r.label), ['UK10861', 'UK10860', 'UK10859']);

/* ── REGRESSION: the bug this file exists for ────────────────────────────────
 * v1.2 parsed row labels with /^#?(\d+)/. On a store whose numbers carry a
 * prefix that matched NOTHING, so the map came up empty and every single order
 * was reported "not found" — the script was completely dead on lidagreen.co.uk.
 */
assert.deepStrictEqual(ids(matchOrders(rows, ['#UK10861'])), ['14157'], 'prefixed number must match');

// THE PRIMARY WORKFLOW: the shipment export column holds POST IDS, and that column
// is what gets pasted in. Matching only the displayed number missed it entirely.
assert.deepStrictEqual(ids(matchOrders(rows, ['14157', '14156'])), ['14157', '14156'],
    'post ids pasted from the export must match');

// Every form an operator can paste for the same order: grid number or post id.
for (const form of ['#UK10861', 'UK10861', 'uk10861', ' #UK-10861 ', '14157', ' 14157 ']) {
    assert.deepStrictEqual(ids(matchOrders(rows, [form])), ['14157'], `form ${JSON.stringify(form)} must match`);
}

// A prefix-stripped number is deliberately NOT accepted: it is indistinguishable from
// a post id, so honouring it risks resolving to a different order entirely.
r = matchOrders(rows, ['10861']);
assert.deepStrictEqual(r.found, [], 'stripped prefix must not match');
assert.deepStrictEqual(r.notFound, ['10861'], 'and it must be reported, not dropped');

// The queue must carry the POST ID, never the displayed number — the order page
// identifies itself by ?post=/?id=, so queuing 10861 would never fire.
assert.deepStrictEqual(ids(matchOrders(rows, ['#UK10861', '#UK10859'])), ['14157', '14154']);

/* ── Duplicates: the script used to open the same order in two tabs ─────────── */
r = matchOrders(rows, ['#UK10861', '14157', 'UK10861']);
assert.deepStrictEqual(ids(r), ['14157'], 'three references to one order open ONE tab');
assert.strictEqual(r.duplicates.length, 2, 'and the two skipped lines are reported');

r = matchOrders(rows, ['#UK10861', '#UK10861']);
assert.deepStrictEqual(ids(r), ['14157']);
assert.deepStrictEqual(r.duplicates, ['#UK10861']);

// On a plain-numeric store one order's NUMBER can be another's POST ID. Still refuse
// to guess there — that would create a shipment for the wrong customer.
const collide = [
    { label: '10861',   id: '14157', url: 'u1' },
    { label: 'UK99999', id: '10861', url: 'u2' },   // its post id == the other's number
];
r = matchOrders(collide, ['10861']);
assert.deepStrictEqual(r.found, [], 'ambiguous reference must not be guessed');
assert.strictEqual(r.ambiguous.length, 1);
// ...but an unambiguous reference to either still works.
assert.deepStrictEqual(ids(matchOrders(collide, ['14157'])), ['14157']);
assert.deepStrictEqual(ids(matchOrders(collide, ['UK99999'])), ['10861']);

// Unknown numbers are reported, not dropped.
r = matchOrders(rows, ['#UK10861', '#UK99999']);
assert.deepStrictEqual(ids(r), ['14157']);
assert.deepStrictEqual(r.notFound, ['#UK99999']);

// Plain numeric stores (lidagreen.com) keep working.
const plain = [{ label: parseOrderNumber('#43075 Ivana Sorace'), id: '43075', url: 'u' }];
assert.deepStrictEqual(ids(matchOrders(plain, ['#43075'])), ['43075']);
assert.deepStrictEqual(ids(matchOrders(plain, ['43075'])), ['43075']);

// Junk input.
assert.deepStrictEqual(matchOrders(rows, ['', '   ', '###']).found, []);
assert.deepStrictEqual(matchOrders([], ['#UK10861']).notFound, ['#UK10861']);

console.log('order matching: 30/30 ok');

// Pre-flight: PostOne rejects ' / \ and needs a unit value outside the EU.
const { cleanText, needsUnitValue } = require('./WooCommerce Order Shipment Creator-1.0.user.js');
assert.strictEqual(cleanText("D'Amico"), 'D Amico');
assert.strictEqual(cleanText('Sant’Anna'), 'Sant Anna');
assert.strictEqual(cleanText('Via Roma 12/A'), 'Via Roma 12-A');
assert.strictEqual(cleanText('Flat 3\\B'), 'Flat 3-B');
assert.strictEqual(cleanText("  O' Neil  "), 'O Neil');
assert.strictEqual(cleanText('Via Del Fuoco Sacro 51'), 'Via Del Fuoco Sacro 51');
assert.strictEqual(cleanText(null), '');
assert.strictEqual(needsUnitValue('CH', ''), true);
assert.strictEqual(needsUnitValue('GB', '0'), true);
assert.strictEqual(needsUnitValue('CH', '15'), false);   // operator value wins
assert.strictEqual(needsUnitValue('IT', ''), false);
assert.strictEqual(needsUnitValue('', ''), false);
console.log('pre-flight fix: 12/12 ok');

// Auto mode: a tab closes only when a NEW tracking number is listed.
const { longTokens, trackingSaved } = require('./WooCommerce Order Shipment Creator-1.0.user.js');
const before = longTokens('Shipment Tracking  Add Tracking Info');
assert.deepStrictEqual(before, []);
const listed = 'Belgium Post - CC123456789BE  Shipped on 30/11/2026';
assert.strictEqual(trackingSaved(before, listed, 'CC123456789BE'), 'CC123456789BE');
assert.strictEqual(trackingSaved(before, listed, 'cc 123456789 be'), 'cc 123456789 be');  // normalised
assert.strictEqual(trackingSaved(before, listed, ''), 'CC123456789BE');        // saved server-side, form empty
assert.strictEqual(trackingSaved(before, 'Add Tracking Info', 'CC123456789BE'), '');   // not listed yet
assert.strictEqual(trackingSaved(before, listed, 'H00TCA0000000001'), '');     // a different number is listed
// An OLD tracking already on the order must never count as the new one.
const old = longTokens('Evri - H00TCA1111111111');
assert.strictEqual(trackingSaved(old, 'Evri - H00TCA1111111111', ''), '');
assert.strictEqual(trackingSaved(old, 'Evri - H00TCA1111111111', 'H00TCA1111111111'), '');
assert.strictEqual(trackingSaved(old, 'Evri - H00TCA1111111111 Evri - H00TCA2222222222', ''), 'H00TCA2222222222');
assert.strictEqual(trackingSaved(undefined, '', ''), '');
console.log('auto tracking check: 10/10 ok');

/* ── REGRESSION (v2.0): live lidagreen.com run, 2026-11-30 ─────────────────────
 * Observed on the real order page (orders 45322, 45328…):
 *  - PostOne does NOT save the tracking server-side and does NOT pre-fill
 *    #tracking_number. Its AST integration copies data-shipment-id from the
 *    "Delete shipment" button into #tracking_number only when "Add Tracking Info"
 *    is clicked. v1.9 waited for a number nothing would ever fill -> timeout.
 *  - When the operator clicked Quick Save by hand meanwhile, v1.9 saw the number
 *    appear and clicked Quick Save AGAIN before AST's post-save reload: six orders
 *    got the same tracking twice and two "Completed order" e-mails.
 *  - AST reloads the page after a save, so the "already clicked" flag must survive
 *    the reload (it is persisted in the pending entry).
 */
const { autoStep, isListed, normNum } = require('./WooCommerce Order Shipment Creator-1.0.user.js');
// #tracking-items text, verbatim shape from order 45328 (number changed).
const ONE = ' Shipment Tracking Move up Move down Show or hide panel Poste Italiane - 3UW1D00000001 Shipped on 30/11/2026 Delete ';
const EMPTY = ' Shipment Tracking Move up Move down Show or hide panel ';
const EXP = '3UW1D00000001';
assert.strictEqual(normNum(' 3uw1d-00000001 '), EXP);
assert.strictEqual(isListed(ONE, EXP), true);
assert.strictEqual(isListed(ONE, '3uw1d00000001'), true);
assert.strictEqual(isListed(EMPTY, EXP), false);
assert.strictEqual(isListed(ONE, '3UW1D0000000'), false, 'a prefix of a listed number is not a match');
assert.strictEqual(isListed(ONE, ''), false);

const base = { now: 10000, ts: 0, expected: '', listText: EMPTY, baseline: [], saveClickedAt: 0, quickSeenAt: 0, quickPresent: true };
const step = (o) => autoStep(Object.assign({}, base, o));
// Before the shipment exists: wait, then time out.
assert.deepStrictEqual(step({}), { action: 'wait' });
assert.strictEqual(step({ now: 121000 }).action, 'fail');
// Shipment exists, not listed, Quick Save present: click it (after one settle tick).
assert.deepStrictEqual(step({ expected: EXP, quickSeenAt: 0 }), { action: 'wait' });
assert.deepStrictEqual(step({ expected: EXP, quickSeenAt: 8500 }), { action: 'click' });
// THE DUPLICATE: once a save was clicked (by us or by hand, before or after the
// reload) the script must never click again — only wait for the listing.
assert.deepStrictEqual(step({ expected: EXP, quickSeenAt: 1, saveClickedAt: 9000 }), { action: 'wait' });
assert.strictEqual(step({ expected: EXP, quickSeenAt: 1, saveClickedAt: 9000, now: 40000 }).action, 'fail');
// Listed = done, whoever saved it.
assert.deepStrictEqual(step({ expected: EXP, listText: ONE, saveClickedAt: 9000 }), { action: 'done', number: EXP });
assert.deepStrictEqual(step({ expected: EXP, listText: ONE }), { action: 'done', number: EXP });
// Already listed before we got here (e.g. saved by hand): never click.
assert.strictEqual(step({ expected: EXP, listText: ONE, quickSeenAt: 1 }).action, 'done');
// An OLD tracking on the order does not count as the new shipment's.
assert.strictEqual(step({ expected: EXP, listText: EMPTY + ' Evri - H00TCA1111111111 ', quickSeenAt: 1 }).action, 'click');
// Quick Save never appears.
assert.deepStrictEqual(step({ expected: EXP, quickPresent: false }), { action: 'wait' });
assert.strictEqual(step({ expected: EXP, quickPresent: false, now: 121000 }).action, 'fail');
console.log('auto mode v2 (live regression): 19/19 ok');
