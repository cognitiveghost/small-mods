// ==UserScript==
// @name         Auto Courier Provider
// @namespace    http://tampermonkey.net/
// @version      1.7
// @description  Detects the courier from the tracking number and saves the tracking info
// @match        */wp-admin/post.php?post=*&action=edit*
// @match        */wp-admin/admin.php?page=wc-orders&action=edit*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/cognitiveghost/small-mods/main/Tampermonkey_scripts/auto-courier-provider.user.js
// @downloadURL  https://raw.githubusercontent.com/cognitiveghost/small-mods/main/Tampermonkey_scripts/auto-courier-provider.user.js
// ==/UserScript==

/* globals jQuery */

(function () {
    'use strict';

    // Tracking-number format -> Advanced Shipment Tracking option value. First match wins.
    // The slugs are the plugin's REAL option values, verified against the live
    // #tracking_provider dropdown — see test_providers.js, which pins them.
    // Adding a courier = adding one line + one line in the test snapshot.
    // Patterns checked against postone.eu/history "Track Partner" (2026-10-29).
    const PROVIDERS = [
        [/^[34]UW/,               'poste-italiane'],       // IT POST EXPRESS (4UW = with COD)
        [/^H00TCA/,               'evri'],                 // Evri (UK)
        [/^H\d{19}$/,             'hermes-de'],            // Hermes (DE), 20 chars
        [/^3SBPB/,                'belgium-post'],         // DHL via B-POST (BE)
        [/^323\d{21}$/,           'belgium-post'],         // B-POST (BE), 24 digits
        [/^CC\d{9}BE$/,           'belgium-post'],         // B-POST (BE/LU)
        [/^L[XY]\d{9}DE$/,        'deutsche-post'],        // Deutsche Post (DE)
        [/^LM\d{9}SE$/,           'postnord-sverige-ab'],  // PostNord (SE)
        [/^L[SFK]\d{9}[A-Z]{2}$/, 'asendia'],              // Asendia (LS=CH, LF/LK=FR)
        [/^(9L|6A)\d{11}$/,       'colissimo'],            // Colissimo (FR), 13 chars
        [/^CP\d{9}IE$/,           'an-post'],              // An Post (IE)
        [/^\dF\d{10}$/,           'fastway-ireland'],      // Fastway (IE), 12 chars
        [/^1042.{18}$/,           'post-at'],              // Austrian Post, 22 chars
        [/^UB\d{9}AT$/,           'post-at'],              // Austrian Post, international
        [/^633.{20}$/,            'correos-express'],      // Correos Express (ES), 23 chars
        [/^323.{20}$/,            'correos-express'],      // Correos Express (ES), 23 chars
        [/^P[KQ][A-Z0-9]{21}$/,   'correos-spain'],        // Correos (ES), 23 chars
        [/^7000.{9}$/,            'fan-courier'],          // FAN Courier (RO), 13 chars
        [/^00828\d{17}$/,         'ctt-express'],          // CTT Express (ES), 22 digits (order 45337, 2026-11-30)
    ];

    function detectProvider(tracking) {
        const t = String(tracking || '').trim().toUpperCase();
        const hit = PROVIDERS.find(([re]) => re.test(t));
        return hit ? hit[1] : '';
    }

    // The dropdown is the source of truth, not this file. Resolving against it means a
    // renamed slug surfaces as a clear message instead of silently selecting nothing.
    function optionFor(select, slug) {
        const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
        const opts = [...select.options].filter((o) => o.value);
        return opts.find((o) => o.value.toLowerCase() === slug) ||
               opts.find((o) => flat(o.value) === flat(slug)) || null;
    }

    // The provider dropdown arrives with AST's default courier already <option selected>
    // (poste-italiane on lidagreen.com, checked live 2026-11-30). That is not an
    // operator choice: v1.6 treated it as one, skipped detection and filed every number
    // under the default. Only a value that differs from the server default wins.
    function chooseProvider(current, serverDefault, detected) {
        if (current && current !== serverDefault) return current;
        return detected || '';
    }

    // Is this exact number already in the saved tracking list? Whole-token match.
    function isListed(listText, tracking) {
        const n = String(tracking || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        return !!n && String(listText || '').toUpperCase().split(/[^A-Z0-9]+/).includes(n);
    }

    if (typeof document === 'undefined') {
        module.exports = { detectProvider, optionFor, PROVIDERS, chooseProvider, isListed };
        return;
    }

    // One save per page load. AST reloads the page after a save; until then a second
    // Quick Save (double click, or another script) must not submit the same number again.
    let saving = false;

    function setProvider(select, value) {
        // The field is a select2; jQuery .trigger('change') is what redraws the widget.
        if (typeof jQuery !== 'undefined') {
            jQuery(select).val(value).trigger('change');
        } else {
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    function processTracking(widget) {
        const trackingInput = document.getElementById('tracking_number');
        const providerSelect = document.getElementById('tracking_provider');
        const saveButton = widget.querySelector('.button-save-form');

        const tracking = trackingInput ? trackingInput.value.trim() : '';
        if (!tracking) { alert('The tracking number field is empty.'); return; }
        if (!providerSelect) { alert('The "Provider" field was not found on this page.'); return; }

        const items = document.getElementById('tracking-items');
        if (isListed(items ? items.textContent : '', tracking)) {
            alert('Tracking ' + tracking + ' is already saved on this order. Not saving it twice.');
            return;
        }

        // A provider picked by hand always wins — never overwrite the operator. The
        // server-preselected default is not "picked by hand".
        const def = [...providerSelect.options].find((o) => o.defaultSelected);
        const slugWanted = chooseProvider(providerSelect.value, def ? def.value : '', detectProvider(tracking));
        if (slugWanted !== providerSelect.value) {
            const slug = slugWanted;
            if (!slug) {
                alert('Unrecognised tracking number format: ' + tracking +
                      '\n\nSelect the provider manually.');
                return;
            }

            const option = optionFor(providerSelect, slug);
            if (!option) {
                // Detection worked; the plugin simply has no such provider. Saying "unknown
                // tracking format" here sends the operator hunting a bug that does not exist.
                console.warn('[provider] "' + slug + '" is not in the dropdown. Similar values:',
                    [...providerSelect.options]
                        .filter((o) => o.value && o.value.toLowerCase().includes(slug.split('-')[0]))
                        .map((o) => o.value + ' | ' + o.textContent.trim()));
                alert('Detected the courier as "' + slug + '", but there is no such ' +
                      'provider in the list.\n\n' +
                      'Select one manually, or add it under\n' +
                      'WooCommerce > Settings > Shipping > Shipment Tracking.\n\n' +
                      'Similar entries are listed in the browser console.');
                return;
            }

            setProvider(providerSelect, option.value);

            if (!providerSelect.value) {
                alert('Could not set the provider to "' + option.value + '".\n\nSelect it manually.');
                return;
            }
        }

        if (!saveButton) { alert('The "Save Tracking" button was not found.'); return; }
        if (saving) return;
        saving = true;
        const quick = document.getElementById('quick-save-tracking');
        if (quick) quick.disabled = true;
        // If AST did not reload (error), allow another try after a while.
        setTimeout(() => { saving = false; if (quick) quick.disabled = false; }, 20000);
        // Let the select2/change handlers settle before submitting.
        setTimeout(() => saveButton.click(), 100);
    }

    function init() {
        const widget = document.getElementById('woocommerce-advanced-shipment-tracking');
        if (!widget || document.getElementById('quick-save-tracking')) return;

        const addBtn = widget.querySelector('.button-show-tracking-form');
        if (!addBtn) return;

        const btn = document.createElement('button');
        btn.id = 'quick-save-tracking';
        btn.type = 'button';
        btn.className = 'button button-primary btn_ast2';
        btn.textContent = 'Quick Save';
        btn.style.cssText = 'margin-top:10px;margin-left:10px;background:#28a745;border-color:#28a745';
        addBtn.parentNode.insertBefore(btn, addBtn.nextSibling);

        btn.addEventListener('click', () => {
            if (saving) return;
            const form = document.getElementById('advanced-shipment-tracking-form');
            const hidden = !form || form.offsetParent === null ||
                           getComputedStyle(form).display === 'none';
            if (hidden) {
                addBtn.click();                                    // open the form first
                setTimeout(() => processTracking(widget), 300);
            } else {
                processTracking(widget);
            }
        });
    }

    // The Shipment Tracking box can render after the page loads; keep trying until the
    // button is in, so a late box still gets Quick Save (the shipment creator's auto
    // mode waits for it).
    function start() {
        init();
        if (document.getElementById('quick-save-tracking')) return;
        const obs = new MutationObserver(() => {
            init();
            if (document.getElementById('quick-save-tracking')) obs.disconnect();
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => obs.disconnect(), 60000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
