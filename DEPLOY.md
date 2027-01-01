# Deployment — Vercel + Supabase

The app is production-ready: `npm run build` passes, the Prisma client regenerates on install
(`postinstall`), the schema is live on Supabase, and the `0_init` migration is baselined so
`prisma migrate deploy` works for future changes.

## What Claude has done
- ✅ Production build verified (all 19 routes, server-rendered on demand).
- ✅ `postinstall: prisma generate` — Vercel regenerates the client automatically.
- ✅ Supabase schema pushed + migration baselined (`Database schema is up to date`).
- ✅ WhatsApp share on invoices & statements.

## What YOU need to do (Vercel console — Claude can't click these)

### 1. Push the code to GitHub
```bash
cd Project/software/inventory-app
git add -A
git commit -m "Inventory, billing & accounts app"
# create a repo on github.com, then:
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```
> `.env` and `import-data/*.csv` / `*.xlsx` are gitignored — your DB password and client data will NOT be pushed. Good.

### 2. Create the Vercel project
1. vercel.com → **Add New → Project** → import the GitHub repo.
2. Framework preset: **Next.js** (auto-detected). Root directory: the repo root.
3. Do **not** deploy yet — set env vars first (next step).

### 3. Set Environment Variables in Vercel (Project → Settings → Environment Variables)
| Name | Value |
|---|---|
| `DATABASE_URL` | your Supabase connection string (same as local `.env`, password `%20`-encoded) |
| `DIRECT_URL` | same as `DATABASE_URL` |
| `AUTH_SECRET` | a fresh secret — generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and paste **only** into Vercel (never commit it) |
| `AUTH_TRUST_HOST` | `true` |

> Add each to **Production** (and Preview if you want preview deploys). Do NOT commit these.

### 4. Deploy
Click **Deploy**. Vercel runs `npm install` (→ `prisma generate`) then `npm run build`.

### 5. First-run setup on production
- Log in with the seeded owner (`owner` / `owner123`) and **change the passwords** (or reseed with real ones).
- Check **Categories → Units** has every unit the client sells in (an import never creates units).
- **Products:** the owner uploads their Excel on **Products → Import from Excel** (see USER-GUIDE §7).
  Send the client `import-data/sample-products.xlsx` (`npm run import:sample`) as a filled example.
- **Customers:** fill `import-data/customers.csv`, then run `npm run db:import` (locally against the
  same Supabase DB). That script no longer imports products.

## Database changes (migrations) — do this BEFORE deploying new code
Vercel's build runs `npm install` and `npm run build` only; it does **not** change the database.
When a change adds a folder under `prisma/migrations/`, apply it first, from your machine, with
`.env` pointing at that client's database:

```bash
npx prisma migrate status    # lists migrations the database hasn't had yet
npx prisma migrate deploy    # applies only those; never resets or deletes data
```

Then deploy. (Code that expects a new column, deployed before its migration, errors on every
page that reads it.) Each client has its own database — run this once per database.

## Backups (spec feature 32)
Supabase makes daily backups only on its **paid** plans (Pro and up); Point-in-Time Recovery is a paid
add-on on top. On the **free** plan there are no automatic backups, so take them yourself:

```bash
npm run db:backup                 # reads the database in .env, writes ../backups/<name>-<time>.sql + .json
npm run db:backup -- D:/backups   # or into another folder
```

It only reads. Do it at least weekly, before every migration, and keep a copy off this computer. The
files hold customer data, so never commit them. Keep the `.sql` and `.json`
together: a restore needs both.

To restore, make a new, empty database, then:

```bash
RESTORE_DATABASE_URL=<its address> npm run db:restore -- ../backups/<file>.sql
```

Don't build it with `npx prisma migrate deploy`: on an empty database that runs `10_…` before `1_…` and fails.

## Notes
- `vercel.json` pins functions to **syd1** (Sydney), next to the Supabase database (ap-southeast-2).
  Keep them together: each database round trip from far away costs ~300 ms, which turns a
  600-product import from seconds into ~35 s.
- Supabase's connection pooler (port 6543) is recommended for serverless if you hit connection
  limits on Vercel; the current direct connection (5432) works for low traffic (2 users).
- SSL: the pg adapter uses `rejectUnauthorized: false` for Supabase's cert chain (see `src/lib/prisma.ts`).
