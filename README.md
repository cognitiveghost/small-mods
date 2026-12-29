# small-mods

Small helper scripts for daily order work.

## Tampermonkey scripts (`Tampermonkey_scripts/`)

| Script | What it does | Runs on |
|---|---|---|
| Order Selector (PostOne + DHL) | Ticks the rows for a pasted list of order numbers | PostOne, DHL Express Commerce |
| Order Selector Shopify | Selects orders from a pasted list with one search | Shopify admin |
| PostOne History Scanner | Bulk scan by item number in PostOne history | PostOne |
| Speedy Returns Scanner | Bulk scan of returned Speedy consignments | MySpeedy |
| WooCommerce Order Shipment Creator | Creates shipments for a list of orders | WooCommerce admin |
| Auto Courier Provider | Detects the courier from a tracking number and saves the tracking | WooCommerce admin |
| WooCommerce to Postone Auto-Fill | Fills the PostOne shipment form from a WooCommerce order | WooCommerce admin, PostOne |
| DHL Nigeria Price Calculator | Splits item prices within the Nigeria customs limits | DHL Express Commerce |

When you change a script, raise its `@version` and keep its `@name`, so Tampermonkey updates the installed copy.

Tests (Node):

```bash
cd Tampermonkey_scripts
node test_nigeria.js && node test_providers.js && node test_shipments.js
```

## Label reference tool (`add_ref_to_lab_v5.py`)

Adds reference numbers from a CSV to PDF labels. Needs `pypdf` and `reportlab`.
