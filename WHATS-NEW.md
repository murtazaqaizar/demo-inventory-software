# What's New

Changes to this installation, newest first. The previous instance's changelog was
deliberately not carried over — it is a different shop's history.

## Bug fixes across billing, stock and money (2027-01-02)

Nothing already saved was changed. These rules apply from now on.

- **Correcting a purchase or bill keeps its account.** If the bank account it was paid from had been
  hidden since, saving any small change moved the money to another account. Now the hidden account,
  customer and products stay on it, marked **(hidden)**.
- **Returns give back exactly what the bill charged**, to the paisa, after its discount. At most the
  full amount comes back, however many returns are made.
- **The same cheque can't be entered twice**: same number, bank and amount.
- **The same old bill number** asks you once before it is saved again.
- **Paying a supplier more than you owe** asks once, as it already did for customers.
- **Making a credit purchase smaller** frees the extra payment as an advance with that supplier.
- **Re-issuing a bill paid by cheque** brings the cheque along. One that was cleared goes back to
  pending, so mark it cleared again. The form tells you.
- **Changing a bill after you said yes to a warning** asks again, because the answer was for the old bill.
- **Samples and breakage** can't be more than what is on the shelf.
- **A customer with a balance, or a supplier you still owe, can't be hidden.** Settle it first.
- **Dashboard sales** are after returns, and show only to logins allowed to see Billing or Reports.
- **Expense heads** typed by the AI assistant as "labour" go under your own **Labour**, not a second head.
- Two people saving the same purchase, product, import or cheque at the same moment can't count it twice.

## Returns, voids and dates (2027-01-01)

Nothing already saved was changed. These rules apply from now on.

- **Returns** ask which bill the goods came from. More than was sold on that bill is refused. With no
  bill chosen, more than the customer ever bought asks you first. The AI assistant follows the same rule.
- **A bill whose goods came back can't be voided**, even when the return didn't name the bill, so the
  stock isn't added twice.
- **Add stock:** taking back a wrong entry stops at what is still on the shelf.
- **Editing a bill paid by cheque** keeps the cheque's number, bank and date.
- Two people editing, voiding or clearing the same thing at the same moment can't count it twice.
- **Purchase order and transfer filters, and the bill and expense downloads**, now use Pakistan dates.
  Something entered between midnight and 5 AM used to show under the day before.
- **Saves no longer get stuck on "Saving…"**, and the web framework has its latest security fixes.

## Add stock without a purchase (2027-01-01)

- **Products**: the stock box has a new choice, **Add stock**. Stock goes up, nothing is added to
  Purchases, and cash, bank, supplier dues and profit stay the same.
- The box now starts on **Choose…** instead of **Return in**, so new stock isn't entered as a return
  by mistake.

## The full sales report on paper (2027-01-01)

- **Sales report**, bill by bill: the **Margin** column was cut off when printed. Every column now
  fits on A4.

## Pay for an outside item from Cash or Bank on the bill (2027-01-01)

- On a **Custom item**, tick **I paid for this item now** and choose Cash or a bank account. Your cost
  comes out of that account when the bill is saved. Not ticked, no money moves, as before.
- Editing the bill corrects the money, and voiding the bill puts it back. Profit is not affected.

## See and remove the entries behind samples and stock corrections (2026-12-31)

- **Reports**: **See entries** next to **Free samples** and **Stock corrections** lists every entry
  behind the amount: date, item, quantity, cost, and which login made it.
- When an entry was a mistake and another entry undid it, the owner can tick **both** and **remove
  them**, with a reason. Only entries that cancel each other out can go, so stock never changes. The
  Activity log keeps a full record. It is refused when
  the books are closed for that date.

## Demo logins that end by themselves (2026-12-29)

- **Users → New demo login.** Type the client's name, type or generate a password, and choose how long
  it works. You get a message to copy to the client.
- It opens Billing, Products and Customer Credit only, and stops at the end time, even for someone
  already signed in. **Add 24 hours** gives more time.

## Safer sign-in, stock and cash (2026-12-28)

- **Wrong passwords.** After 5 wrong tries a login is paused for 15 minutes, in the app and on the AI
  sign-in page. Sign-ins and wrong tries show in the **Activity log**. New passwords need 8 characters.
- **Changing a password signs out** every phone and computer that used the old one. Everyone also has
  to sign in once after this update.
- **The last piece can't be sold twice.** If two people save at the same moment, the second is told
  the stock is short. The same goes for transfers, and for editing or voiding bills and purchases.
- **Cash & Bank:** withdrawals, transfers and balance adjustments now show in the Activity log with
  who made them, and are refused when the books are closed for today.
- **Purchases, Returns and Expenses** have next and previous pages, and the expense total counts
  every expense.

## Balance sheet, and a more accurate profit (2026-12-26)

- **Balance sheet.** Reports → Print → **Balance sheet** (owner only): what the shop owns, what it
  owes, and your share, as of now. It checks itself and says whether the records explain every
  rupee. Also in Download for Excel, and for the owner's AI assistant.
- **Samples given from the Products page** now come off profit, like samples on bills.
- **Broken, lost or miscounted stock** now shows on the income statement as **Stock losses &
  corrections**. Opening stock does not count. Past months change if they had such entries.
- **Returns take back the cost at the time of sale**, not today's cost. Returned custom items now
  take back their cost too: from the customer's bill, or type it on the return.

## Connect your own AI (Claude, ChatGPT, Gemini) — Remote MCP (2026-12-20)

- **Use your own AI assistant with the shop.** Connect Claude, ChatGPT, or Gemini to this app's
  **AI Access** link (**Users → AI Access**) using your normal username and password — no extra AI
  bill from the developer.
- **21 read-only lookup & report tools.** Ask for today's sales, income statement, sales by
  brand/party/bill, receivables aging, customer & supplier statements, stock per location, stock
  ledger, cash/bank movements, cheques, expenses, quotations, and purchase orders. Numbers match
  the web pages exactly.
- **13 guided data-entry tools (preview first).** Upload a photo of a slip or use voice to prepare
  an expense, customer/supplier payment, cheque, new customer/supplier/product, quotation, bill,
  purchase, purchase order, return, or stock transfer. Your AI shows a preview first and only saves
  after you confirm — double calls never save twice.
- **Safe by design.** Owner logins can turn AI access on/off for each staff member and revoke any
  connected AI session from **Users**. Staff AI sessions respect the exact same page permissions
  and cost-visibility rules as the web app. Voiding, editing, reversing, deleting, and closing
  periods stay strictly inside the web app.

## Discount in rupees, many bank accounts, and how expenses were paid (2026-12-18)

- **Discount in rupees.** The bill and quotation discount box now takes rupees, not a percent:
  a Rs 5,100 bill with a Rs 100 discount comes to Rs 5,000. Bills made with a percent keep
  printing it.
- **Your own bank and wallet accounts.** Cash & Bank → **Add account**: UBL 1, UBL 2, Bank Al
  Habib, JazzCash, Easypaisa… each with its own balance and statement. Rename them, or hide one
  that is empty and no longer used.
- **Which account the money went into.** Bills paid online, customer payments, cheques when they
  clear, supplier payments and purchases paid on the spot all ask which account. Editing or voiding
  takes the money back out of the same account.
- **Expenses say how they were paid:** cash, bank transfer, cheque (with its number) or card / ATM,
  and who it was paid to. **Personal / taken out for myself** records the owner's own money on the
  same page, kept out of business expenses and profit.

## More for online orders (2026-12-30)

- **To pack** prints the confirmed website orders: one list to collect the goods with, then one
  part for each order. Goods already sent on a DC slip are left out.
- **Daily tally** has **Mark as checked** for each day. If the day changes later, it says so.
- **Asked for** lists what visitors ask the website for, and makes a purchase order from it. The
  website does not say who asked. An order page has **Make a quotation**.
- **Stock counts to the website.** Off until the owner switches it on in Connection. The website
  then gets the stock here, less what website orders still need, less the pieces you keep for the
  counter. The website key must allow it. If an order changed a count meanwhile, that product
  waits for the next time, so nothing is sold twice.
- The tally now knows the website's discounts, money given back, JazzCash, Easypaisa and card links.
- **Database update:** migration `40_online_orders_more`. It only adds.

## Online Orders from the website (2026-12-27)

- New **Online Orders** page under Sell. It lists the orders placed on the website and says,
  for each one, whether it has a bill here: **Not entered**, **Entered**, **Entered, different**
  or **Not needed**. The menu shows how many are not entered yet.
- New orders arrive by themselves while the software is open, with a line at the top when one
  comes in. **Refresh** reads the website at once.
- **Make the bill** opens a new bill filled in from the order. Check it and save as usual. An
  order never makes a bill or changes stock by itself.
- **Conflicts** shows what does not agree: different total, items, quantity or price, an order
  cancelled on the website that still has a bill, a voided bill, two bills for one order, goods
  sent without a bill, and not enough stock. A difference can be accepted with a reason.
- Bills have a new **Website order no.** box, and the billing search finds it. An order can also
  be linked to a bill that was already made.
- **Daily tally** compares the website and the software day by day, with cash still to come from
  couriers and online sales next to counter sales. **Products and stock** shows website products
  matched to ours, and where price or stock differs. The list can be saved as a CSV file.
- **Setting up:** on the website, go to Settings, Shop software, and make a key. Here, go to
  Online Orders, Connection, and paste the website address and the key.
- **Users** has three new ticks for this. They are off for existing staff logins until ticked.
- The connection reads. The only thing it can send is stock counts, and only if the owner
  switches that on (see the next section).
- If the website key was made with **Hide customer details**, orders show as "Customer 3959" with
  no name, phone, address or note, and bills made from them start as a Cash Sale, which must be paid in full.
- **Installing:** run the database migration `39_online_orders` before putting the new code live.

## Line amounts and a discount on the bill (2026-12-12)

- The bill form now shows each line's **Amount** (Qty × Rate) as you type.
- New **Discount %** box under the items, on bills and quotations. It takes that percent off
  the whole bill and the **Bill total** updates straight away. Udhaar, the customer's balance,
  the dashboard and the reports all use the total after discount.
- The printed bill and quotation show **Subtotal** and **Discount (x%)** only when a discount
  was given. Accepting a quotation keeps its discount; editing a bill keeps it too.
- Returns: type the rate after discount, so the customer gets back what they paid.

## Brand sales bill by bill, and payments on each bill (2026-12-12)

- **Sales by brand** now goes down to the bills: click the **bills** link next to a brand, or
  a party on the brand's party list, to see each bill — number, date, party, quantity, sales,
  returns, net, and profit for logins that may see costs. **Show → Bill by bill** does the same
  for every bill. The total always matches the brand's row.
- Each bill now lists **Payments received against this bill** under it: paid at billing, each
  later payment ticked against it, and anything settled from an advance or a return, then
  **Still owing** or **Fully paid**. On screen only; the printed bill is unchanged.
- Fixed: after clicking a brand or party in the sales report, the filter boxes kept showing the
  old choices.

## Sales by brand and by party (2026-12-12)

- **Reports → Print → Sales by brand / Sales by party**: pick dates and see each brand's sales,
  or each customer's — bills, quantity, sales, returns, net sales and share, plus cost, profit
  and margin for logins that may see costs. Click a brand to see who bought it, or a party to
  see what brands they bought. Prints on the letterhead.

## Choose what each staff login can do on every page (2026-12-11)

- **Users** now has separate ticks under seven more pages, the same way as Billing:
  **Products / Stock**, **Purchases**, **Customer Credit**, **Suppliers**, **Cheques**, **Cash & Bank**
  and **Expenses**. For example, a person can take customer payments but not add customers, or
  add expenses but not void them. With only the page ticked, they can look but not change anything.
- Staff keep everything they could do before. Four things only the owner could do can now be
  given to staff, and start off: **Delete products**, **Import products**, **Reverse payments** and
  **Delete customers**.

## Choose what each staff login can do with bills (2026-12-11)

- **Users** now has separate ticks under **Billing**: **Make bills**, **Edit bills**, **Void
  bills** and **Re-issue bills** (plus **Old bills**, as before). Staff who had Billing keep making
  and editing bills; voiding and re-issuing stay off until the owner ticks them.
- Fixed: staff with Billing did not see **Edit bill** in the list.
- Staff who can't make bills no longer see **Accept — make bill** on a quotation.

## Staff permissions, old bills, stock ledger by brand (2026-12-05)

- **Staff permissions** (Owner): on **Users**, tick which pages each staff login can open —
  Billing, Purchases, Reports, Cash & Bank and the rest — plus **See cost prices & profit**.
  Unticked pages leave the menu and are refused by the system. Existing staff keep exactly what
  they had. Changes (and switching a login off) apply on the person's next click.
- **Old bills**: Billing → **+ Old bill** types in a paper bill from before the system. It takes
  nothing out of stock. Choose **Counts in accounts** (customer balance and reports, like a
  normal bill) or **Record only** (kept for reference, counts nowhere). The paper's bill number
  is saved, shown as **OLD** in the list, and searchable.
- **Import old bills from Excel**: Billing → **Import old bills**. One row per item, rows with the
  same old bill number make one bill. New customers are added for you, unmatched product codes
  become free-text lines, and bills already entered are skipped. Check the preview, then Import;
  **Undo** removes a wrong file.
- **Stock ledger by brand and model**: Stock → **Stock ledger**. Pick a brand, then a model or
  product, location and dates: a summary per product, then each product's in/out history with a
  running balance. Prints on the letterhead.

## Opening stock per location (2026-12-01)

- **New product**: with more than one stock location, opening stock has a box per place —
  e.g. Shop 50 and Warehouse 500 — saved together as the opening count.
- **Excel import**: the template now has a stock column per location (*Shop stock*,
  *Warehouse stock*), so one row holds the stock for every place. Older files using a
  `location` column still work.

## Stock in more than one place: Shop, Warehouse… (2026-11-30)

- **Stock locations** (Owner): add your warehouse — or any other place you keep stock — under
  **Categories → Stock locations**. Everything you had before is in **Shop**; nothing changes
  until you add a second location.
- **Transfers**: move stock between locations, with a numbered slip to print and send with
  the goods. Your total stock never changes — only where it is.
- **Bills** choose **Sell from** (Shop by default). If it's short there, the warning says where
  else the stock is. **Purchases** choose **Receive into**, **returns** where the goods go back,
  and stock adjustments which location they're in.
- **Products** show the stock in each place (*Shop 40 · Warehouse 260*) with a Location filter;
  **Reports** and the stock export show stock and its value per location.
- **Excel import** has an optional **location** column (blank = Shop).
- Fixed: editing or deleting a purchase now restores each product's previous cost. Since
  October, a deleted purchase's cost could stay on as the product's latest cost.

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
