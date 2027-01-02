# Demo Traders — Inventory, Billing & Accounts
## Complete User Guide

This guide explains everything the system does and exactly how to use it, step by step.
No technical knowledge needed. Keep it handy for the first few weeks.

---

## Table of contents

1. [What this system does](#1-what-this-system-does)
2. [Logging in](#2-logging-in)
3. [The two logins: Owner and Staff](#3-the-two-logins-owner-and-staff)
4. [Using it on a phone](#4-using-it-on-a-phone)
5. [FIRST-TIME SETUP (do this once, in order)](#5-first-time-setup-do-this-once-in-order)
6. [The Dashboard](#6-the-dashboard)
7. [Products & Stock](#7-products--stock)
8. [Making a bill (the daily job)](#8-making-a-bill-the-daily-job)
9. [Printing invoices, challans & WhatsApp](#9-printing-invoices-challans--whatsapp)
10. [Customers & Udhaar](#10-customers--udhaar)
11. [Buying stock (Purchases)](#11-buying-stock-purchases)
12. [Suppliers you owe (Payables)](#12-suppliers-you-owe-payables)
13. [Cheques](#13-cheques)
14. [Cash & Bank](#14-cash--bank)
15. [Expenses](#15-expenses)
16. [Reports & Profit](#16-reports--profit)
17. [Changing passwords and demo logins](#17-changing-passwords-and-demo-logins)
18. [Daily / weekly / monthly routine](#18-daily--weekly--monthly-routine)
19. [What the system does NOT do](#19-what-the-system-does-not-do)
20. [Common questions & problems](#20-common-questions--problems)

---

## 1. What this system does

It replaces your notebooks and Excel files with one system that keeps track of:

- **Stock** — what you have, what's running low
- **Bills** — professional A4 invoices with your negotiated rates
- **Udhaar** — exactly how much every customer owes you
- **Payables** — how much you owe your suppliers
- **Money** — cash in hand vs bank, and every cheque
- **Profit** — real monthly and yearly profit, and which products actually make money

It works on the office computer **and** on your phone, and your data is stored safely online.

---

## 2. Logging in

1. Open the website address in any browser (Chrome recommended).
2. Type your **Username** and **Password**.
3. Tap **Sign in**.

> **Tip:** If you're unsure what you typed, tap **Show** next to the password box to reveal it.

**Your login details are provided separately by your developer.** The very first thing you
should do is change both passwords — see [section 17](#17-changing-passwords-and-demo-logins).

To log out, tap **Sign out** at the bottom of the menu.

---

## 3. The two logins: Owner and Staff

There are two accounts, and they see **different things**:

| | Owner | Staff |
|---|---|---|
| Make bills | ✅ | ✅ |
| Manage products & stock | ✅ | ✅ |
| Import products from Excel | ✅ | ❌ |
| Move stock between locations (transfers) | ✅ | ✅ |
| Add / rename stock locations (Shop, Warehouse…) | ✅ | ❌ |
| Customers & udhaar, take payments | ✅ | ✅ |
| **Purchase prices & product cost** | ✅ | ❌ hidden |
| **Profit & income statement** | ✅ | ❌ hidden |
| Suppliers, cheques, cash & bank, expenses | ✅ | ❌ hidden |
| Change passwords | ✅ | ❌ |

This means your staff can run the counter all day without ever seeing what you paid for
goods or how much profit you make. The menu simply shows fewer items when staff log in.

### Choosing what each staff login can open
The table above is what a **new** staff login gets. You can change it for each person: go to
**Users**, and under each staff login tick the pages they may open — Billing, Old bills,
Quotations, Returns, Purchase Orders, Products / Stock, Stock ledger, Transfers, Categories,
Purchases, Customer Credit, Who owes me, Suppliers, Cheques, Cash & Bank, Expenses, Reports —
and **See cost prices & profit**. Press **Save permissions**.

**Choosing what they can do with bills.** Under **Billing** there are five more ticks:

| Tick | What it lets them do |
|---|---|
| **Billing** | Open Billing, see bills, print bills and challans |
| **Make bills** | Make new bills, and turn a quotation into a bill |
| **Edit bills** | Change a bill, only on the day it was made |
| **Void bills** | Cancel a bill; its stock and money are reversed |
| **Re-issue bills** | Replace a bill from an earlier day (the old one is voided) |
| **Old bills** | Enter and import old paper bills; also needed to change one |

The five work only while **Billing** is ticked. A new staff login starts with Billing, Make
bills and Edit bills. Every void and re-issue is recorded in the Activity log with the person's name.

**The same for the other pages.** These pages also have ticks under them. With only the page
ticked, the person can look but not change anything.

| Page | Ticks under it |
|---|---|
| **Products / Stock** | Add and edit products · Change stock · Delete products · Import products |
| **Purchases** | Add purchases · Edit purchases · Void purchases |
| **Customer Credit** | Add and edit customers · Take payments · Reverse payments · Delete customers |
| **Suppliers** | Add and edit suppliers · Pay suppliers · Delete suppliers |
| **Cheques** | Add cheques · Mark cleared or bounced |
| **Cash & Bank** | Drawings and transfers · Adjust balances |
| **Expenses** | Add expenses · Void expenses · Manage heads |

A new staff login starts with Add and edit products, Change stock, Add and edit customers and
Take payments. Receiving a purchase order into stock needs **Add purchases**. A customer's
opening udhaar and credit limit are always owner-only.

- An unticked page disappears from that person's menu, and the system refuses it even if they
  type its address.
- It takes effect on their next click; they don't need to log out.
- **Users**, **Shop details** and the **Activity log** are always owner-only.
- Giving a money page (Purchases, Reports…) shows that page's money to that person.
- Switching a login off (**Deactivate**) stops it on its next click too.

---

## 4. Using it on a phone

The system fits phone screens automatically.

- Tap **Menu** at the top to open the navigation, tap a page to go there.
- Lists (products, customers, bills) appear as **cards**, one per row, with labels — no
  need to scroll sideways.
- Everything you can do on the computer, you can do on the phone.

---

## 5. FIRST-TIME SETUP (do this once, in order)

Do these steps **in this order** — later steps depend on earlier ones.

### Step 1 — Change both passwords
Go to **Users** → set a new password for Owner and for Staff. (See [section 17](#17-changing-passwords-and-demo-logins).)

### Step 2 — Check your units (and stock locations)
Go to **Categories** → **Units**. Make sure every unit you sell in is there — Piece, Meter,
Feet, Kilogram, Dozen… Tick **Allow decimals** for units you sell in parts (2.5 m).

**Stock in more than one place?** Under **Categories → Stock locations**, add each place you keep
stock (e.g. *Warehouse*). **Shop** is already there.

Units and locations are the two things an Excel import can't create for you, so set them up first.

### Step 3 — Enter your products
With many products, **import them from Excel** — see [Importing products from Excel](#importing-products-from-excel).
It is much faster than typing them one by one, and every row is checked before anything is saved.

To add a single product instead, go to **Products / Stock** → **+ New product** and fill in:

- **Product (category)** — what the product is, e.g. `Angle Grinder`. The category also decides
  the unit it is counted in. Add new categories under **Categories**.
- **Brand** — pick from your brand list, or leave **No brand**. Add brands under **Categories**.
- **Model** — e.g. `GWS 600`
- **Colors** — tick every color it comes in. Stock is then kept separately for each color.
- **Size** — e.g. `4 inch` · **Variant** — e.g. `1.0mm`
- **Specification** — e.g. `670W, 11000 rpm`. Shown on the products list and searchable; not
  printed on bills, to keep bill lines short.
- **Low-stock alert level** — when stock falls to this number, the system warns you
- **Opening stock** — how many you have **right now** (per color, if it has colors). With more
  than one stock location there's a box for each place — e.g. **Shop 50**, **Warehouse 500**.
- **Cost (Rs)** — what one unit costs you *(Owner only; you can leave it 0 and it will be set
  automatically the first time you record a purchase)*

*(Brand, model, size and variant tell products apart: a Bosch GWS 600 grinder and a Makita
9553NB grinder are two separate products. The same category + brand + model + size + variant
twice is refused as a duplicate.)*

Tap **Save product**. A unique code (PRD-0001, PRD-0002…) is created automatically.

### Step 4 — Enter your customers and what they already owe
Go to **Customers (Udhaar)** → fill the **Add customer** form:

- **Name**, **Phone**
- **Opening udhaar (Rs)** — how much this customer owes you **today**

Tap **Add customer**. This makes the system match reality from day one.

### Step 5 — Enter your suppliers
Go to **Suppliers (Payables)** → add each local supplier you buy from on credit.

### Step 6 — Enter your opening cash and bank balance
Go to **Cash & Bank** → use the **Opening / adjust** box:
- Choose **Cash in Hand**, enter the cash amount you have, note "Opening cash", tap **Apply**.
- Choose **Bank**, enter your bank balance, tap **Apply**.

**Setup is now complete.** You can start billing.

---

## 6. The Dashboard

The first screen after login shows:

- **Active products** — how many products you have
- **Customers** — how many customers
- **Low-stock items** — how many products need reordering
- **Low-stock alerts** — the actual list of products running low, with how many pieces are left

Check this every morning.

---

## 7. Products & Stock

Go to **Products / Stock**. You'll see every product with its code, brand and model, size and
variant, specification, current stock in its unit (per color, for products with colors), and
(Owner only) its latest cost.

A red **Low** tag appears when stock has fallen to or below the alert level you set.

**Finding products:** search by name, code, brand, model, size, specification or color, or tap
the **Product**, **Color** and **Brand** chips to filter. Filters combine — e.g. Angle Grinder + Bosch.

**With more than one stock location**, each product shows where its stock is under the total —
*Shop 40 pcs · Warehouse 260 pcs*. Tap a **Location** chip to see just that place: the column
shows what's in it ("In Warehouse"), with the total underneath. The **Low** tag always looks
at the total across all locations.

### Adding a product
Tap **+ New product** — see [Step 3 above](#step-3--enter-your-products).

### Importing products from Excel
*(Owner only.)* Tap **Import from Excel** on the Products page.

1. Tap **Download template**. The Excel file has three sheets:
   - **Products** — fill this one. One row per product; a product that comes in several colors
     gets **one row per color**, each with that color's opening stock.
   - **How to fill** — instructions and example rows.
   - **Your lists** — the units, categories, brands, colors and locations you already have, so
     you spell them the same way.
2. Fill the **Products** sheet. Only **category** is required. **unit** is only needed for a
   category you don't have yet. Opening stock goes in a **column per location** — *Shop stock*,
   *Warehouse stock* … — on the same row: e.g. 50 under *Shop stock* and 500 under *Warehouse
   stock*. Leave a column blank if there's none there. A column for a location that doesn't
   exist (or a typo like *Warehous stock*) stops the upload — add the location under Categories
   first, or fix the column name. *(Older files with one `location` column and an
   `opening_stock` column, one row per place, still work.)*
3. Tap **Upload .xlsx or .csv** and choose your file. **Nothing is saved yet.** Every row is
   checked and shown as:
   - **New** — will be added
   - **Skip** — that product already exists; it is left exactly as it is
   - **Problem** — something must be fixed; the note says what, and which Excel row
4. Check the line **"This import will also add…"** — it names every new category, brand and
   color. A typo here (`Bosh` instead of `Bosch`) would become a new brand, so fix it in Excel.
5. If there are problems, fix them in Excel (or tap **Download problem & skipped rows**, which
   gives you just those rows with the reason next to each) and upload again. **Import** stays
   greyed out until there are no problems.
6. Tap **Import**. Everything is saved together — if anything goes wrong, nothing is saved,
   so you never end up with half a list.

> **Sizes like 7/29 or 4/1:** Excel quietly turns these into dates. Format the size column as
> **Text** before typing them. If it happens, the preview tells you which row.

> **Old .xls files** can't be read — open them in Excel and **Save As → Excel Workbook (.xlsx)**.

#### Uploaded the wrong file? Undo it
Right after an import, the screen shows **Undo this import**. Later, use **Recent imports** at
the bottom of the Import page — it lists your last 10 imports, each with its own **Undo**.

- Undo removes **exactly what that import added**: its products with their opening stock, and
  any categories, brands and colors it created (unless something else uses them now). Nothing
  else in your shop is touched.
- Tap **Undo this import** → it tells you how many products will be removed → **Yes, undo**.
- **Undo is refused if any of those products have been used since** — put on a bill,
  quotation, purchase or return, or had their stock changed. They are part of your records
  then; the message lists which products, so you can correct or hide them instead.
- So **check right after importing** — the sooner you undo, the simpler it is.

### Changing stock by hand
Each product row has a small control with a dropdown and a quantity box:

| Choose | Use it when | Effect on stock |
|---|---|---|
| **Add stock** | You want more stock without recording a purchase | Adds pieces; **not shown in Purchases, and money and profit don't change** |
| **Return in** | Goods come back and no money or credit is given. For a normal customer return use the **Returns** page | Adds pieces back |
| **Sample out** | You give a free sample/bonus outside a bill | Removes pieces; the cost comes off profit as a free sample |
| **Adjust ±** | Correcting a count, or goods broken or lost | Adds or removes (type `-5` to remove 5); the cost changes profit |

The first count of a new product (opening stock) never changes profit.

**Add stock** does not record what you paid or what you owe a supplier. To record that, use the
**Purchases** page instead (not both, or the stock is counted twice). Typed the wrong number? Choose
**Add stock** again with a minus (e.g. `-5`).

Type the quantity **in the product's unit** (pieces, meters, feet…), pick the color if the
product has colors, then tap **Apply**. With more than one location, also pick **where** — it
starts on the Location chip you're viewing, so a stock count in the Warehouse view adjusts the
Warehouse.

### Stock in more than one place (Shop, Warehouse…)
Every piece of stock is in a location. Everything from before locations existed is in **Shop**.
Once you add a second location (Categories → Stock locations), these choices appear:

| Where | Choice | Default |
|---|---|---|
| **Bills** | **Sell from** — stock comes out of this location | Shop |
| **Purchases** | **Receive into** — where the goods arrive | Shop |
| **Returns** | **Goods go back into** | Shop |
| **Changing stock by hand** | which location the change is in | the Location chip you're viewing |
| **New product** | an opening-stock box per location (per color, if it has colors) | — |
| **Excel import** | a stock column per location (*Shop stock*, *Warehouse stock*) | — |

**Moving stock — Transfers.** Go to **Transfers** → **+ New transfer**, pick **Move from** and
**To**, and add the products. The stock shown is what's in the "from" place — you can't move
more than is there. Saving gives a numbered **transfer slip** to print and send with the goods
(with *Sent by* / *Received by* lines). A transfer never changes your total stock — only where it is.
The **Transfers** page lists every old voucher with the items moved. Search by product, voucher
number or note, filter by location, or pick a date range.

**On a bill**, if the chosen location is short, the warning says where else it is:
*"only 5 pcs in Shop — Warehouse has 200 pcs: transfer it first, or sell from there."*

A location can be renamed any time. It can only be deleted if nothing was ever stocked there;
Shop can never be deleted.

### Stock ledger by brand and model
**Stock → Stock ledger.** Choose a **Brand** and press **Show**; then narrow it by **Model**,
one **Product**, a **Location** or dates if you like. You get a summary line per product
(brought forward, in, out, closing) and then each product's full ledger: every purchase, sale,
return, adjustment and transfer by date, with a running balance. **Print / PDF** prints it on
your letterhead. Products with no movement in the period are left out unless you tick
*Include products with no movement*. One product's ledger is also under its name on the
products list.

---

## 8. Making a bill (the daily job)

Go to **Billing** → **+ New bill**.

### a) Choose the customer
- Pick the customer's name from the dropdown, **or**
- Leave it as **Cash Sale (walk-in)** for a customer you don't track.

With more than one stock location, a **Sell from** box appears next to the customer (Shop by
default). The stock shown on each line is what's in that location.

### b) Choose how it's being paid
| Method | Meaning |
|---|---|
| **Cash** | Money received now → goes into Cash in Hand |
| **Online transfer** | Money received now → goes into a bank or wallet. When you have more than one (UBL 1, JazzCash…), **Transferred to** asks which. |
| **Cheque** | You'll be asked for cheque number, bank and date; it goes to the cheque register as *pending* |
| **Udhaar (pay later)** | Nothing received now → added to the customer's balance |

### c) Add the items
For each line:
1. **Select product** from the dropdown.
2. **Unit** — Piece, Box or Carton.
3. **Qty** — how many of that unit (e.g. `2` boxes).
4. **Rate Rs** — the price you agreed, **per unit chosen**. You can type any rate — prices
   are negotiable.

Tap **+ Add line** for more products. Tap **✕** to remove a line.

Each line shows its **Amount** (Qty × Rate) on the right as you type, so you can check every
line before saving. A free sample line shows **Free**.

**Helpful things the system does automatically:**

- **Last price reminder** — if you've sold this product to this customer before, it shows
  *"Last: Rs 130.00 / box"* under the line and fills that rate in. This stops you
  accidentally undercharging a repeat customer.
- **Below-cost warning** — if a rate is below what the goods cost you, a yellow warning
  appears listing the products before saving. You can tap **Save anyway** if the deal is
  intentional, or **Go back** to fix the price.
  *(Staff see the warning but never see the actual cost figure.)*

### Paying for an outside item from the bill
On a **+ Custom item** line, tick **I paid for this item now**, choose **Cash** or the **bank account** you
paid from, and type **your cost**. When you save the bill, quantity × cost comes out of that account. It
shows in Cash & Bank as "Bill #… bought … from outside".

- Not ticked: no money moves. The cost is only used to work out your profit, as before.
- Editing the bill corrects the money. Voiding the bill puts it back. If you really did spend it, enter it
  again on Purchases or Expenses.
- Don't also enter the same item on the **Purchases** page, or the money is taken out twice.
- Profit doesn't change with the tick: the cost is counted once either way.

### d) Free samples / bonus items
Tick **Free sample / bonus** on a line (e.g. "buy 10 get 1 free"). The rate becomes blank,
the customer is charged nothing, stock still reduces, and the cost is still recorded so your
profit stays honest.

### e) Discount on the whole bill
Under the items is the **Subtotal**, then a **Discount Rs** box. Type the discount in rupees
(for example `100`, `500` or `1000`) and the system takes it off the whole bill and shows the new
**Bill total**: a Rs 5,100 bill with a Rs 100 discount comes to Rs 5,000. Payments, udhaar and the
customer's balance all use the total after discount. Leave the box empty (or 0) for no discount.
The discount can't be more than the bill.

The printed bill shows **Subtotal** and **Discount** only when a discount was given (bills made
12–18 Dec 2026, when the box took a percent, still print their percent); a bill
without one looks exactly as before. Quotations have the same box, and accepting a quotation
brings its discount onto the bill. Editing a bill keeps its discount and lets you change it.

In reports, the discount comes off sales. In profit per product and sales by brand, a bill's
discount is shared across its lines by their amounts.

### f) Save
Check the **Bill total** at the bottom, then tap **Save & print**. The invoice opens ready
to print.

### g) Old bills (paper bills from before the system)
**Billing → + Old bill** (or tick **Old bill — don't change stock** on a new bill). Fill it in
like a normal bill, with the date on the paper and, if you want, the **old bill number** from
the paper. The goods already left long ago, so **no stock is taken out**. Then choose:

- **Counts in accounts** — adds to the customer's balance (and any cash, cheque or bank you
  enter on that date) and shows in sales reports, like a normal bill.
- **Record only** — saved and printable for reference, but counts nowhere: no balance, no
  payment, not in reports.

Old bills get the next bill number and show **OLD** (with the paper number) in the bill list;
you can search by the paper number. Voiding or editing an old bill never touches stock.
Only the owner, and staff given the **Old bills** permission, can enter them.

**Many old bills at once, from Excel:** Billing → **Import old bills**.

1. **Download template** and fill the **Old bills** sheet: one row per item. Rows with the same
   **old_bill_no** make one bill. Each bill needs a **date** (like 15/03/2026), a **customer**,
   and per item a **qty**, a **rate_rs**, and either a **product_code** (PRD-0001) or the item's
   name in **item**.
2. Optional per bill: **paid_rs** and **paid_by** (cash or online — cheques must be added by hand),
   **record_only** (yes = counts nowhere), **notes**, and **phone** (to tell apart two customers
   with the same name).
3. Upload it. Every row is checked first and nothing is saved until you press **Import**.

What the import does for you: a customer not in the system yet is **added** (the preview lists
them by name, so check the spelling); a product code that matches makes a stock line, anything
else is saved as a **free-text line**; an old bill number that is already entered is **skipped**,
so you can fix problems and upload the same file again. Stock never changes.

Uploaded the wrong file? **Undo this import** (right after importing, or under *Recent imports*)
deletes its bills, their payments and the customers it added. It is refused once one of its bills
has been edited, voided or had a return — fix those bills one by one instead. The owner, or the
person who made the import, can undo it.

---

## 9. Printing invoices, challans & WhatsApp

After saving (or from **Billing** → the list of bills):

### Print the invoice
On the invoice screen tap **Print / Save as PDF**. It's formatted for a normal **A4** printer.
In the print window you can also choose "Save as PDF" to make a PDF file.

### Print a delivery challan (gate pass)
From the **Billing** list, tap **Challan** on that bill. This is a separate document for goods
leaving your premises — it lists quantities and pieces but **no prices**, with signature lines.

### Send on WhatsApp
Tap the green **Share on WhatsApp** button. WhatsApp opens with a message to that customer
already written (invoice number and total). If you want to send the PDF itself, first use
**Print → Save as PDF**, then attach that file in the chat. You tap send — nothing is ever
sent automatically.

---

## 10. Customers & Udhaar

Go to **Customers (Udhaar)**. Every customer shows one running balance — exactly what they
owe you right now.

- **Amber amount** = they owe you that much
- **Settled** = nothing owing
- **Credit** = you owe them (they've overpaid)

### Recording a payment
When a customer pays, find their row, type the **amount** in the small box, choose
**Cash / Online / Cheque**, and tap **Pay**. Their balance drops immediately, and cash or
bank goes up.

On the customer's statement, **Receive payment** also lets you tick **which bills** the money
is for. Money not ticked against a bill is an advance and settles the oldest bills first, so
you never have to tick anything if you don't want to.

**Which payment came against a bill?** Open the bill (Billing → **Print invoice**). Under the
bill, **Payments received against this bill** lists what was paid when the bill was made, each
later payment ticked against it (date, Cash / Online / Cheque, amount), and any part settled
from an advance or a return. The last line says **Still owing** or **Fully paid**. This list is
on screen only; the printed bill keeps showing the totals. The statement's **Payments
received** list shows the same thing the other way round: each payment and the bills it went
against.

### Customer statement
Tap **View** on a customer to open their statement. It shows the opening balance, every
udhaar bill and every payment in order, and the closing balance.

- Use **From** / **To** dates and tap **Filter** to show a specific period (e.g. last month).
- Tap **Print / PDF** to print or save it.
- Tap **Share on WhatsApp** to send them the summary.

---

### Printing a list of who owes you (bill by bill)
Money → Who owes me → **Bill-wise list / Print** (also under Reports → Print). Each customer is listed with every unpaid bill: bill date, bill number, bill amount, balance still due and how many days since the bill. Each customer has a total and the list ends with a grand total. Pick one customer, or only bills older than so many days, then press **Print / PDF**.

## 11. Buying stock (Purchases)

*Owner only.* Go to **Purchases** → **+ New purchase**.

1. **Supplier** — pick the supplier, or leave as "none / cash purchase".
2. **Paid by** — *Cash in hand* or *Bank* takes the money out of that account; *On credit* adds it to what you owe the supplier (pay later from Suppliers).
3. Tick **Import (landed cost)** if the goods came from abroad. Extra boxes appear:
   - **Freight**, **Customs duty**, **Clearing**, **Local transport**
4. Add a line per product: **product**, **pieces received**, **cost per piece (Rs)**.
5. With more than one stock location, pick **Receive into** — where the goods arrive (Shop by default).
6. Tap **Save purchase**.

**What happens automatically:**
- Stock goes **up** by the pieces received.
- For imports, the extra costs are **spread fairly across the items by value**, giving each
  product its true **landed cost** per piece — not just the supplier's price.
- Each product's **latest cost** updates, which is what profit is calculated from.
- If it was on credit, the supplier's payable goes up.
- If it was paid by cash or bank, the goods value plus any import extras come out of that account.

**Receiving a purchase order:** open the order and press **Receive into stock**. The purchase form opens filled from the order: check what arrived, pick a product for any line typed by hand, choose **Paid by**, and save. The order is marked received. Deleting that purchase puts the order back to open.

> **Example:** you import 10 pcs at Rs 100 and 10 pcs at Rs 50, with Rs 150 total extras.
> The system charges Rs 100 of the extras to the first product (Rs 110/pc landed) and
> Rs 50 to the second (Rs 55/pc landed) — in proportion to their value.

---

### Goods bought for an outside sale (not into stock)
Bought something only to pass straight on to a customer? On the purchase form, set **Receive into** to **Don't add to stock (bought for outside sale)**. The purchase is still recorded: the supplier's balance (on credit) or your cash/bank (paid) changes as normal, but your stock does not. When you bill the customer, add it as a **Custom item — not from stock** and fill in its cost, so your profit is right.

## 12. Suppliers you owe (Payables)

*Owner only.* Go to **Suppliers (Payables)**.

- Add a supplier with the **Add supplier** form.
- Each supplier shows the **payable** — what you currently owe them.
- To record a quick payment, type the amount in their row, pick **Cash** or **Bank**, and tap
  **Pay**. The payable drops and that account reduces.
- Tap a supplier's name for their **statement**: every credit purchase with what is paid and
  still owing on it, a running balance, and **Print / PDF**.
- On the statement, **Pay supplier** lets you tick which credit purchases the payment is for.
  Money not against a purchase is an advance and settles the oldest purchases first.
- Ticked the wrong purchase? Under **Payments made**, tap **Remove** next to it and choose:
  **Keep as advance** (the money stays paid to the supplier) or **Reduce the payment** (the
  money goes back into cash or bank).
- A supplier you paid more than you owe shows **Advance paid**. Paying more than you owe asks
  you once first: press **Pay anyway** if it is meant.
- The bottom row shows your **total payable** across all suppliers, with any advances beside it.

---

## 13. Cheques

*Owner only.* Go to **Cheques**. This tracks every cheque until it actually clears.

### Recording a cheque
Fill the **Record cheque** form:
- **Type** — *Received* (from a customer) or *Issued* (you wrote it)
- **Cheque #**, **Bank**, **Amount (Rs)**, **Date**, and optionally the party name

Cheques you take on a bill (payment method = Cheque) are added here automatically.

### Following it up
Every cheque starts as **PENDING**. When you hear from the bank, tap:
- **Cleared** — first pick the account in the box next to it (**into UBL 1**, **into Cash in Hand**…
  for a cheque received; **from UBL 1**… for one you issued). The money moves in or out of that account.
- **Bounced** — no money moves; the cheque is marked bounced

This is how you always know which cheques are still outstanding.

---

## 14. Cash & Bank

*Owner only.* Go to **Cash & Bank**.

### Your accounts (banks and wallets)
The **Accounts** box lists every account with its balance. Tap **Add account** to add each bank
account and wallet you take money in: for example **UBL 1**, **UBL 2**, **Bank Al Habib 1**,
**Bank Al Habib 2**, **JazzCash**, **Easypaisa**. Give it a name, choose **Bank / wallet** (or
**Cash** for a second cash box), type the account or wallet number if you like, and the money in
it now. That amount goes in as its opening balance.

From then on every place money comes in or goes out asks which account:
- a bill paid by online transfer (**Transferred to**),
- a customer payment (**Received into**),
- a cheque when it clears,
- a supplier payment and a purchase paid on the spot (**Paid from**),
- an expense (**Paid from**), drawings and transfers.

The account box only appears when you have more than one account of that kind, so a shop with
one bank sees the same screens as before.

**Rename** changes the name or number; old entries follow the new name. **Hide** takes an account
off the pick lists; it only works once the account holds Rs 0 (transfer the money out first), and
the main Cash and main Bank accounts can't be hidden. **Show hidden accounts** lists them again
with **Bring back**.

Three boxes below:

| Box | Use |
|---|---|
| **Owner withdrawal (drawing)** | Money you take out for personal use. Choose account, amount, tap **Record drawing**. |
| **Transfer** | Moving money between cash and bank. |
| **Opening / adjust** | Setting your starting balance, or correcting a mistake. Use a minus sign to reduce. |

> **Important:** owner withdrawals are **not** business expenses. They reduce your cash but
> do **not** reduce your profit — this keeps the profit figure honest.

Below, **Recent money movements** lists the last 25 movements — sales received, customer
payments, supplier payments, expenses, drawings, cheques cleared and transfers.

---

## 15. Expenses

*Owner only.* Go to **Expenses** to record what it costs to run the business.

Choose **Business expense** or **Personal / taken out for myself** first.

Fill in **Head** (Electricity, Water, Storage/Rent, Labour, Transport, Salaries, Other, or your
own), **Amount**, **Paid from** (Cash in Hand, or which bank / wallet), **Date**, who it was
**Paid to** (optional) and a note, then tap **Add expense**.

When it is paid from a bank, **How** asks whether it was a **Bank transfer**, a **Cheque** (type
the cheque number) or a **Card / ATM withdrawal**. So one page records "I gave a cheque from UBL 1
to K-Electric", "I transferred from Bank Al Habib to the driver", or "I took cash out by card".

Each expense reduces that account and is subtracted in the income statement.

**Personal** money comes out of the account the same way and is listed with a **Not a business
cost** tag, but it is an owner drawing: it is not counted in business expenses or profit. The list
shows business expenses and personal money as two separate totals.

Moving money from a bank into Cash in Hand (an ATM withdrawal for the shop's own cash) is not an
expense: use **Transfer** on the Cash & Bank page.

---

## 16. Reports & Profit

*Owner only.* Go to **Reports**.

### Choosing the period
- Pick a **Month** and tap **View month**, or
- Type a **Year** and tap **View year**.

### Income statement
```
Sales                        (everything you billed)
 − Cost of goods sold        (what those goods cost you)
= Gross profit
 − Operating expenses        (electricity, salaries, transport …)
 − Free samples (marketing)  (cost of giveaways, on bills and from the Products page)
 − Stock losses & corrections (goods broken, lost or counted short; a gain adds back)
= Net profit                 ← the real number
```
Owner drawings are **excluded** — taking money out is not a business loss.

When goods are returned, profit takes back the cost they were **sold at**, not today's cost.

### Balance sheet
*Owner login only.* **Reports → Print → Balance sheet**. It shows how the shop stands right now:

- **Assets**: cash and bank, cheques not cleared yet, what customers owe you, and stock at average cost.
- **Liabilities**: what you owe suppliers, and advances customers have paid.
- **Owner's equity**: your share. It lists where it came from: opening amounts, profit, less drawings.

The line at the bottom should say **Balanced**. If it says an amount is not explained by the
records, something is missing or was changed outside the app: ask for it to be checked.

Some amounts have only one side recorded, for example when you edit a product's cost by hand.
They are listed on their own lines, with the reason under the sheet.

The sheet is always **as of now**. It can't show a past date, because old average costs are not
kept. To keep a record, print it or download it for Excel at each month end.

### See or remove the entries behind samples and corrections
Tap **See entries** next to **Free samples** or **Stock losses & corrections**. You see each entry
made on the Products page (they have no bill or voucher) and each sample given on a bill.

If an entry was a mistake and a second entry was made to undo it, the **owner** can tick **both**,
type a reason and tap **Remove for good**. Only entries that cancel each other out have a tick box,
so your stock never changes. To take out a sample that is on a bill, edit or void the bill.

### Profit per product
A table showing, for every product sold in that period: pieces sold, revenue, cost, and
**profit** (green = making money, red = losing money). Sorted best-first, so you can see at a
glance which products to push and which to rethink.

### Sales by brand / Sales by party
**Reports → Print → Sales by brand** (or **Sales by party**). Pick the dates, then choose:

- **By brand**: how much each brand sold — bills, quantity, sales, returns, net sales and its
  share of the total. Products with no brand are one row (**No brand**), typed-in bill lines
  another (**Custom items**).
- **By party**: the same figures for each customer.
- **Bill by bill**: every bill in the period — bill number, date, party, quantity, sales,
  returns and net sales (plus cost and profit). Pick a **Brand** to see only that brand's lines
  on each bill, and a **Party** to see only their bills. A return made against a bill comes off
  that bill; a return not against any bill is its own row.

Click a brand to see **which parties bought it**, or the small **bills** link next to it to see
**every bill with that brand**. On a brand's party list, click a party to see **their bills for
that brand**. Without a brand chosen, clicking a party shows **which brands they bought**. Click
a bill number to open the bill. The **Brand** and **Party** boxes do the same from the form. Cost, profit and margin
columns show only to logins allowed to **See cost prices & profit**.

Returns come off in the period they were made. Voided bills, record-only old bills and free
samples don't count, so net sales here always equal **Sales** on the income statement for the
same period. One bill can hold several brands, so the brand rows' bill counts don't add up to
the total. **Print / PDF** prints it on your letterhead.

### Stock summary
How many active products you have, how many are low, and the list of low-stock items. With more
than one stock location, a small table shows the stock and its value **in each location**; the
Excel stock export also gets a quantity column per location.

> **One thing to know about profit:** the system values sales at the product's **average cost**
> on the day of the sale. A purchase at a new price moves the average for later sales only.

---

## 17. Changing passwords and demo logins

### Giving a client a demo login
*Owner only.* Go to **Users** → **New demo login**.
1. Type the **Client name**. The username is made from it.
2. Type a **Password** or tap **Generate**.
3. Choose how long it works: 24 hours, 48 hours, 7 days, or up to the end of a date.
4. Tap **Create demo login**, then **Copy message**, and paste it to the client. The password can't be
   shown again.

It opens Billing (and making bills), Products and Customer Credit only. To show more, tick more pages
under that login. When the time ends, the client's next click takes them to the sign-in page. Under
**Logins**, **Add 24 hours** gives more time and **Deactivate** ends it early.

### Changing a password

*Owner only.* Go to **Users**. You'll see both accounts (Owner and Staff).

For the account you want to change:
1. Type the **New password** (at least 8 characters).
2. Type it again in **Confirm**.
3. Tap **Update owner** / **Update staff**.

Every phone and computer signed in with the old password is signed out, including yours if you
changed your own. Sign in again with the new one.

A green confirmation appears. Tap **Show** if you want to check what you typed.

Passwords are stored scrambled (hashed) — nobody, including your developer, can read them.
If a password is forgotten, the Owner can simply set a new one here.

---

## 18. Daily / weekly / monthly routine

**Every day**
- Check the **Dashboard** for low-stock alerts.
- Make bills as sales happen (**Billing → + New bill**).
- Record customer payments as money comes in (**Customers**).
- Record expenses as they're paid (**Expenses**).

**Every week**
- Check **Cheques** for anything still pending.
- Check **Suppliers** for what you owe.
- Reorder anything on the low-stock list.

**Every month**
- Record any remaining expenses for the month.
- Open **Reports**, pick the month, and read the **income statement**.
- Look at **profit per product** — push the winners.
- Send statements to customers with large balances (**Customers → View → Share on WhatsApp**).

---

## 19. What the system does NOT do

These were agreed as out of scope, so there are no surprises:

- **No tax / FBR / NTN invoicing** — this is for your own internal tracking.
- **No aging reports or credit limits** — no "how old is this debt" breakdown, no automatic blocking.
- **No barcode scanning** — product codes are generated and picked on screen.
- **No advance orders or quotations** — billing and delivery happen together.
- **English interface and A4 printing only** — no Urdu interface, no thermal receipts.
- **WhatsApp sending is not automatic** — the chat opens ready, you tap send.

Any of these can be added later as a separate piece of work.

---

## 20. Common questions & problems

**I typed the password but it says incorrect.**
Check for capital letters and extra spaces, and tap **Show** to see what you typed. If still
stuck, the Owner can reset it in **Users**. If the Owner password is lost, contact your developer.

**I can't see Purchases / Reports / Cash & Bank in the menu.**
You're logged in as **Staff**. Those are Owner-only. Sign out and sign in as Owner.

**I billed the wrong quantity / wrong customer.**
Bills can't be edited once saved (this keeps the records honest). Record a **Return in** on
the product to put the stock back, and make a fresh correct bill. For an udhaar bill, record
a payment or adjustment against the customer to correct the balance.

**Stock number looks wrong.**
Use **Adjust ±** on the product to correct it — enter the difference (e.g. `-3`), and it's
recorded as an adjustment so the history stays traceable.

**A customer returned goods.**
Go to **Returns → New return**. It puts the goods back and settles the money together. For a
custom item you can type what it cost you; left blank, the cost on their bill is used when the
name matches. If the bill had a discount, enter the **rate after the
discount** on the return (for example a Rs 1,000 item on a 10% discount bill returns at Rs 900),
so the customer gets back what they actually paid.

**The profit looks too high.**
Check that each product's cost is right (Products page) and that custom items on bills have a
cost: an item with no cost counts as pure profit. See [section 16](#16-reports--profit).

**Do I need to save or back up?**
Saving: no. Everything saves the moment you tap the button, and the data lives online. If your phone
or computer breaks, your records are safe — just log in from another device.

Backups: ask whoever looks after your system how often a backup is taken and when the last one was.
Automatic daily backups depend on the hosting plan, so don't assume you have them.

**It says my login is paused, or my right password is refused.**
After 5 wrong tries a login is paused for 15 minutes. Wait, then try again. The Owner can also end
the pause at once by setting a new password in **Users**. Wrong tries show in the **Activity log**.

**Can two people use it at once?**
Yes. The Owner and Staff can both be logged in on different devices at the same time.

---

## 21. Connecting your own AI (Claude, ChatGPT, Gemini)

You can connect your own **Claude**, **ChatGPT**, or **Gemini** account directly to this shop app
using its **Remote MCP** link. You pay only your own AI subscription — there is no AI fee from your
developer.

### Step 1: Turn on AI access *(Owner only)*
1. Go to **Users**.
2. In the **AI Access** panel, copy the **Remote MCP URL** (it ends in `/api/mcp`).
3. **Owner** logins have AI access on by default. **Staff** logins start off — toggle a staff
   member on only if you want them to connect their own AI.

### Step 2: Connect from Claude, ChatGPT, or Gemini
1. In your AI app's connector / MCP settings, paste the **Remote MCP URL** copied above.
2. When the sign-in screen opens, enter your normal shop **username and password**.
3. Choose the access level:
   - **Read-only (`mcp:read`)** — ask questions and read reports, statements, stock, and lists.
     Nothing can ever be saved or changed.
   - **Read + Guided Data Entry (`mcp:write`)** — also prepare new entries by chat, voice, or
     uploading a photo of a slip.
4. Tap **Allow**. (Tap **Deny** if you do not recognize the app name or redirect address shown.)

### Step 3: Everyday use (always Preview → Confirm)
- **Ask questions:** *"How much does Demo Hardware Store owe me?"*, *"Show December income
  statement"*, *"Which products are low in stock?"*
- **Record entries by voice or photo:** Snap a photo of an expense receipt, cheque, or supplier
  slip and say *"Record this expense from Cash in Hand"*. Your AI will **always show a preview
  first** (amounts, account, customer/supplier, stock impact, and any warnings). Check it and say
  *"Yes, confirm"* before anything is saved.
- **No accidental duplicates:** If a network glitch makes your AI retry the same confirmed entry,
  it is saved only **once**.

### What your AI follows & cannot do
- **Same permissions as the web app:** A staff member's AI can only see the pages ticked on
  **Users**. If **See cost prices & profit** is off, their AI never receives costs, margins, or
  stock valuation.
- **Web-only actions (AI cannot do these):** Voiding or editing bills, reversing payments, bouncing
  cheques, deleting products/customers, closing accounting periods, changing passwords/users, or
  editing shop settings.

### Disconnecting or revoking access
- Open **Users → AI Access** and tap **Revoke** next to any active AI session to cut it off
  immediately.
- Changing a user's password, switching a user inactive, or turning off their AI toggle also signs
  out all of their connected AI sessions right away.

---

*Demo Traders — Inventory, Billing & Accounts. For support, contact your developer.*
