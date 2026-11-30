# What's New

Changes to this installation, newest first. The previous instance's changelog was
deliberately not carried over — it is a different shop's history.

## Import products from Excel; brand, model & specification (2026-11-30)

- **Import from Excel** (Owner): Products → Import from Excel. Download the template, fill
  it, upload it, and check every row in a preview — New, Skip (already exists) or Problem with
  the Excel row number — before anything is saved. Missing categories, brands and colors are
  created; existing products are never changed. Everything is saved together or not at all.
- **Undo an import**: uploaded the wrong file? Undo it right after, or later from **Recent
  imports**. It removes exactly what that import added — refused if any of its products have
  been used on a bill, quotation, purchase or return since.
- Products now have a **Brand**, **Model** and **Specification**. Brands are kept as a list
  under Categories. Brand and model print on bills, challans and quotations, and appear in
  search, the product picker, reports and exports. Products can be filtered by brand.
- "Variant / brand" on the product form is now just **Variant**.
- Reports now tell products of the same category apart (they used to show only "Grinder").
- Purchase details now show each product's full description and color.

## Earlier changes (2026-10 – 2026-11)

Categories with their own units, decimal quantities, stock per color, quotations, applying
account payments to the oldest bills, and purchase orders. *(Added here retroactively; these
shipped before this changelog was kept up to date.)*

## Setup (2026-08-22)

- First install. Inventory, billing, customer udhaar, supplier payables, cash and bank
  tracking, expenses and the income statement are all in place.
- Loaded with **demo data** — every product, customer, supplier and bill in the system
  right now is invented, so the software can be tried out before any real figures go in.
