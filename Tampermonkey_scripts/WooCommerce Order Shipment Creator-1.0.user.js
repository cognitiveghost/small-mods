// ==UserScript==
// @name         WooCommerce Order Shipment Creator
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  Opens orders from a list and auto-clicks Create Shipment on each order page; cleans ' / \ and fills the non-EU unit value first. Auto mode clicks Quick Save once to save the tracking, then closes the tab.
// @match        https://lidagreen.com/wp-admin/edit.php*
// @match        https://lidagreen.com/wp-admin/post.php*
// @match        https://lidagreen.com/wp-admin/admin.php*
// @match        https://lidagreen.co.uk/wp-admin/edit.php*
// @match        https://lidagreen.co.uk/wp-admin/post.php*
// @match        https://lidagreen.co.uk/wp-admin/admin.php*
// @match        https://lidagreen.fr/wp-admin/edit.php*
// @match        https://lidagreen.fr/wp-admin/post.php*
// @match        https://lidagreen.fr/wp-admin/admin.php*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/cognitiveghost/small-mods/main/Tampermonkey_scripts/WooCommerce%20Order%20Shipment%20Creator-1.0.user.js
// @downloadURL  https://raw.githubusercontent.com/cognitiveghost/small-mods/main/Tampermonkey_scripts/WooCommerce%20Order%20Shipment%20Creator-1.0.user.js
// ==/UserScript==

(function () {
    'use strict';

    const QUEUE_KEY = 'wc_shipment_queue';
    const QUEUE_TTL_MS = 10 * 60 * 1000;   // a queue older than this is abandoned, not replayed
    const MODE_KEY = 'wc_shipment_mode';   // 'standard' | 'auto'
    // {postId: {ts, baseline, saveClickedAt}} — survives the reloads after Create and
    // after AST's save. New key in v2.0: a still-installed v1.9 must never pick up a
    // v2 entry (it would click Quick Save a second time — the duplicate bug).
    const PENDING_KEY = 'wc_shipment_track_pending_v2';
    const AUTO_TIMEOUT_MS = 120 * 1000;    // no tracking by then = shipment not created
    const SAVE_CONFIRM_MS = 25 * 1000;
    const DELETE_BTN = '[data-toggle="sksoftware-postone-for-woocommerce-shipment-delete"]';

    // ─── ORDERS LIST PAGE ────────────────────────────────────────────────────
    function isOrdersListPage() {
        const params = new URLSearchParams(window.location.search);
        // Legacy: edit.php?post_type=shop_order
        if (window.location.pathname.includes('edit.php') && params.get('post_type') === 'shop_order') return true;
        // HPOS: admin.php?page=wc-orders (list = no action=edit)
        if (window.location.pathname.includes('admin.php') && params.get('page') === 'wc-orders' && params.get('action') !== 'edit') return true;
        return false;
    }

    function initListPage() {
        waitForElement('#the-list', function () {
            addProcessButton();
        });
    }

    function getMode() {
        try { return localStorage.getItem(MODE_KEY) === 'auto' ? 'auto' : 'standard'; } catch (e) { return 'standard'; }
    }

    function addProcessButton() {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;top:70px;right:20px;z-index:99999;display:flex;' +
            'flex-direction:column;align-items:stretch;gap:6px;background:#fff;padding:8px;' +
            'border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.25);font:13px system-ui,sans-serif';

        const select = document.createElement('select');
        select.id = 'wc-shipment-mode';
        select.title = 'Standard: create shipments, tabs stay open.\n' +
                       'Auto: create shipments, save tracking, close each tab that succeeded.';
        [['standard', 'Standard (tabs stay open)'],
         ['auto', 'Auto: save tracking + close tab']].forEach(function (o) {
            const opt = document.createElement('option');
            opt.value = o[0]; opt.textContent = o[1];
            select.appendChild(opt);
        });
        select.value = getMode();

        const button = document.createElement('button');
        const label = function () {
            button.textContent = select.value === 'auto' ? 'Process + Save Tracking' : 'Process Orders';
        };
        label();
        select.addEventListener('change', function () {
            try { localStorage.setItem(MODE_KEY, select.value); } catch (e) { /* not fatal */ }
            label();
        });
        button.style.cssText = `
            padding: 12px 20px;
            background: #28a745;
            color: white;
            border: none;
            border-radius: 6px;
            cursor: pointer;
            font-weight: bold;
            font-size: 13px;
        `;
        button.addEventListener('mouseover', function () { button.style.background = '#218838'; });
        button.addEventListener('mouseout', function () { button.style.background = '#28a745'; });
        button.addEventListener('click', function () { onProcessClick(select.value === 'auto'); });
        box.appendChild(select);
        box.appendChild(button);
        document.body.appendChild(box);
    }

    // ─── MATCHING (pure — see test_shipments.js) ─────────────────────────────
    // Exactly TWO ways to refer to an order, both exact:
    //   post id        14157     <- the shipment EXPORT column, and the only id the
    //                              order page itself answers to (?post=/?id=)
    //   order number   UK10861   <- what the orders grid displays
    // These are independent sequences: #UK10861 lives at ?id=14157. The old
    // /^#?(\d+)/ recognised neither on a prefixed store, so every order came back
    // "not found".
    //
    // A prefix-stripped "10861" is deliberately NOT accepted. It cannot be told apart
    // from a post id, so on a plain-numeric store it could resolve to a different
    // order — i.e. a shipment for the wrong customer. Paste the grid number or the
    // post id; both are unambiguous.
    const normKey = function (s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); };

    // A row reads "#UK10861 Tatiana Silva" — number and customer name separated by a
    // SINGLE space, so splitting on whitespace runs the name into the key. Take the
    // leading token instead.
    function parseOrderNumber(text) {
        const m = String(text || '').trim().match(/^#?\s*([A-Za-z0-9][A-Za-z0-9\-_\/]*)/);
        return m ? m[1] : '';
    }

    /**
     * @param {Array}  rows       [{label:'UK10861', id:'14157', url:'…'}]
     * @param {Array}  requested  raw pasted lines
     * @returns {{found:Array, notFound:Array, ambiguous:Array, duplicates:Array}}
     */
    function matchOrders(rows, requested) {
        const index = {};   // key -> [row, …]
        const add = function (key, row) {
            if (!key) return;
            const list = index[key] = index[key] || [];
            if (list.indexOf(row) === -1) list.push(row);
        };

        rows.forEach(function (row) {
            add(normKey(row.label), row);    // UK10861  (orders grid)
            add(normKey(row.id), row);       // 14157    (export column)
        });

        const found = [], notFound = [], ambiguous = [], duplicates = [], taken = {};

        requested.forEach(function (raw) {
            const k = normKey(raw);
            if (!k) return;

            const hits = index[k] || [];
            if (!hits.length) { notFound.push(raw); return; }
            if (hits.length > 1) {
                // Only reachable on a plain-numeric store where one order's number is
                // another's post id. Refuse to guess rather than ship the wrong parcel.
                ambiguous.push(raw + ' -> #' + hits.map(function (h) {
                    return h.label + ' (id ' + h.id + ')';
                }).join(', #'));
                return;
            }

            const row = hits[0];
            // The same order reached us twice — as UK10861 and 14157, or just pasted
            // twice. Without this the script opened a second tab for the same order.
            if (taken[row.id]) { duplicates.push(raw); return; }
            taken[row.id] = true;
            found.push(row);
        });

        return { found: found, notFound: notFound, ambiguous: ambiguous, duplicates: duplicates };
    }

    function readRows() {
        return [].slice.call(document.querySelectorAll('a.order-view')).map(function (link) {
            const strong = link.querySelector('strong');
            const label = parseOrderNumber((strong || link).textContent);
            // The queue is matched against the ?post=/?id= URL param on the order page,
            // so a row is only usable if we can read that id off its link.
            const idMatch = (link.getAttribute('href') || '').match(/[?&](?:post|id)=(\d+)/);
            return (label && idMatch) ? { label: label, id: idMatch[1], url: link.href } : null;
        }).filter(Boolean);
    }

    function onProcessClick(auto) {
        const input = prompt(
            'Enter order numbers to process (one per line):\n\n' +
            'Accepts the order number (#UK10861) or the post id (14157),\n' +
            'the column the shipment export gives you.\n\nExample:\n#UK10861\n#UK10860'
        );
        if (!input) return;

        const requested = input.split('\n')
            .map(function (n) { return n.trim(); })
            .filter(Boolean);

        if (requested.length === 0) {
            alert('No order numbers entered.');
            return;
        }

        const rows = readRows();
        const res = matchOrders(rows, requested);
        const found = res.found, notFound = res.notFound,
              ambiguous = res.ambiguous, duplicates = res.duplicates;

        const problems = function () {
            let out = '';
            if (notFound.length) {
                out += '\n\nNot found on this page (' + notFound.length + '):\n' +
                       notFound.join('\n') +
                       '\n\nNote: a number with its prefix stripped (10861 instead of ' +
                       'UK10861) is not accepted — use the grid number or the post id.';
            }
            if (ambiguous.length) {
                out += '\n\nAmbiguous - these match more than one order, ' +
                       'paste the post id instead:\n' + ambiguous.join('\n');
            }
            if (duplicates.length) {
                out += '\n\nSkipped ' + duplicates.length + ' duplicate line(s) - ' +
                       'the same order was listed more than once:\n' + duplicates.join('\n');
            }
            return out;
        };

        if (found.length === 0) {
            alert('None of the entered orders were found on this page.' + problems() +
                  (rows.length ? '\n\nThis page shows ' + rows.length + ' orders, e.g. ' +
                                 rows.slice(0, 3).map(function (r) { return '#' + r.label; }).join(', ')
                               : '\n\nNo order rows were readable on this page at all.'));
            return;
        }

        if (found.length > 10 &&
            !confirm('This will open ' + found.length + ' tabs at once. Continue?')) return;

        const newIds = found.map(function (f) { return f.id; });
        const q = readQueue();
        // Re-queuing an order in the other mode replaces its old mode.
        const autoIds = q.auto.filter(function (id) { return newIds.indexOf(id) === -1; })
                              .concat(auto ? newIds : []);
        saveQueue(Array.from(new Set(q.ids.concat(newIds))), autoIds);

        // Opened synchronously: window.open must stay inside the click gesture or the
        // popup blocker drops every tab after the first.
        let opened = 0;
        found.forEach(function (order) {
            if (window.open(order.url, '_blank')) opened++;
        });

        let msg;
        if (opened < found.length) {
            msg = 'Opened only ' + opened + ' of ' + found.length + ' tabs — the popup blocker ' +
                  'stopped the rest.\nAllow pop-ups for this site, then run it again.';
        } else {
            msg = 'Opening ' + opened + ' order(s) for shipment creation.';
            if (auto) msg += '\nAuto mode: tabs close themselves once tracking is saved;\n' +
                             'tabs marked with a warning sign need your attention.';
        }
        msg += problems();
        if (notFound.length) {
            msg += '\n\nMake sure these orders are visible on the current page/filter.';
        }
        toast(msg, opened === found.length && !notFound.length && !ambiguous.length);
    }

    // ─── SINGLE ORDER PAGE ───────────────────────────────────────────────────
    function isOrderEditPage() {
        const params = new URLSearchParams(window.location.search);
        // Legacy: post.php?action=edit
        if (window.location.pathname.includes('post.php') && params.get('action') === 'edit') return true;
        // HPOS: admin.php?page=wc-orders&action=edit
        if (window.location.pathname.includes('admin.php') && params.get('page') === 'wc-orders' && params.get('action') === 'edit') return true;
        return false;
    }

    function initOrderPage() {
        const params = new URLSearchParams(window.location.search);
        const postId = params.get('post') || params.get('id');
        if (!postId) return;

        // Second load after Create reloaded the page: just keep waiting for the tracking.
        const pending = readPending()[postId];
        if (pending) { runAutoTracking(postId, pending); return; }

        const queue = readQueue();
        if (!queue.ids.includes(postId)) return;
        const auto = queue.auto.includes(postId);

        // Consume the entry immediately. If the click then fails we say so out loud rather
        // than leaving the order armed to fire on the next manual visit.
        const without = function (id) { return id !== postId; };
        saveQueue(queue.ids.filter(without), queue.auto.filter(without));

        waitForElement(
            CREATE_BTN,
            function (btn) {
                if (btn) {
                    let entry = null;
                    if (auto) {
                        // Snapshot what the tracking box lists BEFORE creating, so an old
                        // tracking number is never mistaken for the new one.
                        entry = { ts: Date.now(), baseline: longTokens(trackingListText()) };
                        setPending(postId, entry);
                    }
                    btn.click();
                    if (auto) runAutoTracking(postId, entry);
                } else if (auto) {
                    autoFail(postId, 'the "Create Shipment" button never appeared.');
                } else {
                    toast('Order ' + postId + ': the "Create Shipment" button never appeared.\n' +
                          'Create this shipment manually.', false);
                }
            },
            10000
        );
    }

    // ─── AUTO MODE: save tracking, close the tab ─────────────────────────────
    // What the live site really does (checked 2026-11-30, lidagreen.com):
    //  1. Create -> PostOne ajax -> page reload. The new shipment's tracking number is
    //     on the "Delete shipment" button as data-shipment-id. Nothing is saved into
    //     Shipment Tracking and #tracking_number stays EMPTY.
    //  2. PostOne's AST integration copies that number into #tracking_number only when
    //     "Add Tracking Info" is clicked. Quick Save (Auto Courier Provider) does that
    //     click, detects the courier and saves.
    //  3. AST reloads the page after the save; the number is then listed in
    //     #tracking-items.
    // So this script clicks Quick Save itself — exactly ONCE per order. The click is
    // recorded in localStorage before it happens, so neither the post-save reload nor
    // a Quick Save clicked by hand can lead to a second save.
    function trackingWidget() { return document.getElementById('woocommerce-advanced-shipment-tracking'); }

    // Text of the box minus the entry form and controls = the saved tracking list.
    function trackingListText() {
        const w = trackingWidget();
        if (!w) return '';
        const c = w.cloneNode(true);
        c.querySelectorAll('#advanced-shipment-tracking-form, form, input, select, textarea, button, script, style')
         .forEach(function (n) { n.remove(); });
        return c.textContent || '';
    }

    function expectedNumber() {
        const del = document.querySelector(DELETE_BTN);
        return del ? normNum(del.getAttribute('data-shipment-id')) : '';
    }

    function runAutoTracking(postId, entry) {
        const alerts = [];
        let quickSeenAt = 0, finished = false;

        const markSaving = function () {
            if (entry.saveClickedAt) return;
            entry.saveClickedAt = Date.now();
            setPending(postId, entry);
        };

        // A blocking alert() in a background tab would freeze the run until someone looks
        // at it. Capture instead; one raised after the save click means it refused to save.
        window.alert = function (msg) {
            alerts.push(String(msg));
            console.warn('[shipment auto] alert:', msg);
            if (entry.saveClickedAt) stop(false, 'tracking not saved: ' + msg);
        };

        // The operator clicked Quick Save / Save by hand: that is the one save. Our own
        // .click() calls are untrusted events and do not land here.
        const onManual = function (e) {
            if (e.isTrusted && e.target.closest &&
                e.target.closest('#quick-save-tracking, #woocommerce-advanced-shipment-tracking .button-save-form')) {
                markSaving();
            }
        };
        document.addEventListener('click', onManual, true);

        function stop(ok, why) {
            if (finished) return;
            finished = true;
            clearInterval(timer);
            document.removeEventListener('click', onManual, true);
            if (ok) autoDone(postId, why); else autoFail(postId, why, alerts);
        }

        const tick = function () {
            // Re-read the shared flag: another tab of the same order may have saved.
            const cur = readPending()[postId];
            if (cur && cur.saveClickedAt) entry.saveClickedAt = cur.saveClickedAt;
            const quick = document.getElementById('quick-save-tracking');
            if (quick && !quickSeenAt) quickSeenAt = Date.now();
            const r = autoStep({
                now: Date.now(), ts: entry.ts, expected: expectedNumber(),
                listText: trackingListText(), baseline: entry.baseline,
                saveClickedAt: entry.saveClickedAt || 0,
                quickPresent: !!quick, quickSeenAt: quickSeenAt
            });
            if (r.action === 'done') stop(true, r.number);
            else if (r.action === 'fail') stop(false, r.why);
            else if (r.action === 'click') { markSaving(); quick.click(); }
        };
        const timer = setInterval(tick, 1000);
    }

    function autoDone(postId, number) {
        clearPending(postId);
        document.title = '\u2713 ' + document.title;
        toast('Order ' + postId + ': tracking ' + number + ' saved. Closing this tab.', true);
        setTimeout(function () {
            window.close();
            // Only tabs opened by script may close themselves; say so if this one wasn't.
            setTimeout(function () {
                toast('Done. This tab was not opened by the script, so close it yourself.', true);
            }, 800);
        }, 1500);
    }

    function autoFail(postId, why, alerts) {
        clearPending(postId);
        document.title = '\u26A0 ' + document.title;
        const other = (alerts || []).filter(function (m) { return why.indexOf(m) === -1; });
        const extra = other.length ? '\n\nMessages from the page:\n' + other.join('\n') : '';
        banner('Order ' + postId + ': needs attention, ' + why + extra);
    }

    // ─── PRE-FLIGHT FIX (pure — see test_shipments.js) ───────────────────────
    // PostOne rejects ' / \ in receiver fields, and refuses a non-EU parcel (GB, CH, …)
    // without a customs unit value. Both are fixed on the form right before the
    // "Create shipment" click reaches the plugin.
    const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
                'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
    const DEFAULT_UNIT_VALUE = '9.99';

    // "D'Amico" -> "D Amico", "Via Roma 12/A" -> "Via Roma 12-A"
    function cleanText(s) {
        return String(s || '').replace(/['’‘`]/g, ' ').replace(/[\/\\]/g, '-').replace(/\s+/g, ' ').trim();
    }

    // An operator-entered value always wins; only an empty/zero one is filled.
    function needsUnitValue(country, value) {
        return !!country && EU.indexOf(country) === -1 && !(parseFloat(value) > 0);
    }

    const CREATE_BTN = 'button[data-toggle="sksoftware-postone-for-woocommerce-shipment-create"]';
    const FIELD = '_sksoftware_postone_for_woocommerce_form_field_';
    const CLEAN_FIELDS = ['receiver_name', 'receiver_company_name', 'receiver_address_line_1',
                          'receiver_address_line_2', 'receiver_address_number', 'receiver_city',
                          'receiver_region', 'receiver_postal_code'];
    const field = function (name) { return document.querySelector('[name="' + FIELD + name + '"]'); };

    function preflight() {
        const changed = [];
        CLEAN_FIELDS.forEach(function (name) {
            const el = field(name);
            if (!el) return;
            const v = cleanText(el.value);
            if (v === el.value.trim()) return;
            changed.push(name.replace('receiver_', '') + ': ' + el.value + ' -> ' + v);
            el.value = v;
        });

        const country = field('receiver_country'), unit = field('unit_value');
        if (country && unit && needsUnitValue(country.value, unit.value)) {
            unit.value = DEFAULT_UNIT_VALUE;
            changed.push('unit value: ' + DEFAULT_UNIT_VALUE + ' (' + country.value + ' is outside the EU)');
        }

        if (changed.length) toast('Fixed before creating the shipment:\n' + changed.join('\n'), true);
    }

    // ─── TRACKING CHECK (pure — see test_shipments.js) ───────────────────────
    // Tracking numbers are long runs of letters/digits (CC123456789BE, H00TCA…).
    function longTokens(text) {
        const m = String(text || '').toUpperCase().match(/[A-Z0-9]{10,}/g) || [];
        return Array.from(new Set(m));
    }

    /**
     * Is a newly saved tracking number listed?
     * @param {string[]} baseline  tokens listed before Create was clicked
     * @param {string}   listText  current saved-list text (form excluded)
     * @param {string}   num       value of #tracking_number, if any
     * @returns {string} the saved tracking number, or '' if none yet
     */
    function trackingSaved(baseline, listText, num) {
        const fresh = longTokens(listText).filter(function (t) { return (baseline || []).indexOf(t) === -1; });
        if (num) {
            const n = String(num).toUpperCase().replace(/[^A-Z0-9]/g, '');
            return fresh.indexOf(n) !== -1 ? num : '';
        }
        return fresh.length ? fresh[0] : '';
    }

    // "3uw1d-0000 0001" -> "3UW1D00000001"
    function normNum(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

    // Is this exact number listed? Whole-token match, so a prefix never counts.
    function isListed(listText, num) {
        const n = normNum(num);
        if (!n) return false;
        return String(listText || '').toUpperCase().split(/[^A-Z0-9]+/).indexOf(n) !== -1;
    }

    /**
     * One auto-mode decision, from the page state.
     * @param {object} s  {now, ts, expected, listText, baseline, saveClickedAt,
     *                     quickPresent, quickSeenAt}
     *   expected       data-shipment-id of the new PostOne shipment ('' = none yet)
     *   saveClickedAt  persisted: a save was already clicked (by us or by hand)
     * @returns {{action:'done',number:string}|{action:'click'}|{action:'wait'}|{action:'fail',why:string}}
     */
    function autoStep(s) {
        if (s.expected) {
            if (isListed(s.listText, s.expected)) return { action: 'done', number: s.expected };
        } else {
            // No PostOne button to read: fall back to "a new number got listed".
            const fresh = trackingSaved(s.baseline, s.listText, '');
            if (fresh) return { action: 'done', number: fresh };
        }
        if (s.saveClickedAt) {
            // Never a second click. Only wait for the listing (AST reloads after a save).
            return s.now - s.saveClickedAt > SAVE_CONFIRM_MS
                ? { action: 'fail', why: 'tracking ' + s.expected + ' was submitted but never appeared ' +
                                         'in the Shipment Tracking list.' }
                : { action: 'wait' };
        }
        if (s.now - s.ts > AUTO_TIMEOUT_MS) {
            return { action: 'fail', why: !s.expected
                ? 'no PostOne shipment appeared within ' + (AUTO_TIMEOUT_MS / 1000) +
                  ' s, so it was probably not created.'
                : 'shipment ' + s.expected + ' exists but the "Quick Save" button never appeared ' +
                  '(is the Auto Courier Provider script on?). Save the tracking by hand.' };
        }
        if (!s.expected || !s.quickPresent) return { action: 'wait' };
        // One settle tick after the button appears: the other script attaches its click
        // handler right after inserting it.
        if (!s.quickSeenAt || s.now - s.quickSeenAt < 1000) return { action: 'wait' };
        return { action: 'click' };
    }

    // ─── UTILITIES ───────────────────────────────────────────────────────────
    // The queue is {ts, ids}. Anything older than QUEUE_TTL_MS is dropped, so a tab that
    // was never opened (popup blocked, browser closed) cannot silently fire days later.
    // `auto` lists the ids queued in auto mode.
    function readQueue() {
        const empty = { ids: [], auto: [] };
        try {
            const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY));
            if (!parsed || !Array.isArray(parsed.ids)) return empty;
            if (Date.now() - (parsed.ts || 0) > QUEUE_TTL_MS) {
                localStorage.removeItem(QUEUE_KEY);
                return empty;
            }
            return { ids: parsed.ids, auto: Array.isArray(parsed.auto) ? parsed.auto : [] };
        } catch (e) {
            return empty;
        }
    }

    function saveQueue(ids, auto) {
        if (!ids.length) { localStorage.removeItem(QUEUE_KEY); return; }
        localStorage.setItem(QUEUE_KEY, JSON.stringify({ ts: Date.now(), ids: ids, auto: auto || [] }));
    }

    // Pending auto-tracking runs, kept across the reload Create may trigger.
    function readPending() {
        try {
            const all = JSON.parse(localStorage.getItem(PENDING_KEY)) || {};
            const live = {};
            Object.keys(all).forEach(function (id) {
                if (!all[id]) return;
                // A save clicked late in the window still gets its full confirm time.
                const ref = Math.max(all[id].ts || 0, all[id].saveClickedAt || 0);
                if (Date.now() - ref < AUTO_TIMEOUT_MS + SAVE_CONFIRM_MS) live[id] = all[id];
            });
            return live;
        } catch (e) {
            return {};
        }
    }

    function writePending(all) {
        try {
            if (Object.keys(all).length) localStorage.setItem(PENDING_KEY, JSON.stringify(all));
            else localStorage.removeItem(PENDING_KEY);
        } catch (e) { /* not fatal */ }
    }

    function setPending(id, entry) { const all = readPending(); all[id] = entry; writePending(all); }
    function clearPending(id) { const all = readPending(); delete all[id]; writePending(all); }

    // Persistent red bar for a tab left open on purpose.
    function banner(message) {
        const el = document.createElement('div');
        el.textContent = message;
        el.style.cssText = 'position:fixed;top:40px;left:50%;transform:translateX(-50%);z-index:999999;' +
            'padding:14px 40px 14px 18px;border-radius:6px;color:#fff;background:#c5221f;' +
            'font:600 14px system-ui,sans-serif;max-width:640px;white-space:pre-wrap;' +
            'box-shadow:0 4px 12px rgba(0,0,0,.35)';
        const x = document.createElement('span');
        x.textContent = '\u00D7';
        x.style.cssText = 'position:absolute;top:8px;right:14px;cursor:pointer;font-size:20px';
        x.addEventListener('click', function () { el.remove(); });
        el.appendChild(x);
        document.body.appendChild(el);
    }

    function toast(message, ok) {
        const el = document.createElement('div');
        el.textContent = message;
        el.style.cssText = 'position:fixed;top:60px;right:20px;z-index:999999;padding:12px 18px;' +
            'border-radius:6px;color:#fff;font:600 13px system-ui,sans-serif;max-width:320px;' +
            'box-shadow:0 4px 12px rgba(0,0,0,.3);white-space:pre-wrap;background:' +
            (ok ? '#28a745' : '#c5221f');
        document.body.appendChild(el);
        setTimeout(function () { el.remove(); }, ok ? 4000 : 12000);
    }

    /**
     * Polls for a CSS selector until found or timeout reached.
     * @param {string} selector
     * @param {function} callback  Called with the found element
     * @param {number}  [timeout]  Max wait in ms (default 5000)
     */
    function waitForElement(selector, callback, timeout) {
        var maxWait = timeout || 5000;
        var waited = 0;
        var interval = 500;

        var el = document.querySelector(selector);
        if (el) {
            callback(el);
            return;
        }

        var timer = setInterval(function () {
            waited += interval;
            var el = document.querySelector(selector);
            if (el) {
                clearInterval(timer);
                callback(el);
            } else if (waited >= maxWait) {
                clearInterval(timer);
                callback(null);
            }
        }, interval);
    }

    // Node (test harness) has no DOM — expose the pure part and stop here.
    if (typeof document === 'undefined') {
        module.exports = { matchOrders, parseOrderNumber, cleanText, needsUnitValue, longTokens, trackingSaved,
                           autoStep, isListed, normNum };
        return;
    }

    // ─── ENTRY POINT ─────────────────────────────────────────────────────────
    if (isOrdersListPage()) {
        initListPage();
    } else if (isOrderEditPage()) {
        // Capture phase: runs before the plugin's own handler, for the auto-click
        // below and for a manual click alike.
        document.addEventListener('click', function (e) {
            if (e.target.closest && e.target.closest(CREATE_BTN)) preflight();
        }, true);
        initOrderPage();
    }

})();
