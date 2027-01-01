/**
 * Load a backup made by `npm run db:backup` into a NEW, EMPTY database.
 *
 *   RESTORE_DATABASE_URL=postgresql://… npm run db:restore -- ../backups/<file>.sql
 *
 * The target must be named on purpose: .env is never read, because it points at
 * the working database. A database that already has tables is refused.
 *
 * `npx prisma migrate deploy` can't build an empty database here. It sorts the
 * migration folders by name, so 10_ runs before 1_. This runs them in number
 * order, then copies the backup's own migration history, so later migrations
 * deploy as normal.
 *
 * At the end every table is compared with the backup, value by value.
 */
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const file = process.argv[2];
const url = process.env.RESTORE_DATABASE_URL;
if (!file || !url) {
  console.error("Usage: RESTORE_DATABASE_URL=<new empty database> npm run db:restore -- <backup>.sql");
  process.exit(1);
}
type Row = Record<string, unknown>;
const sql = fs.readFileSync(file, "utf8");
const backup = JSON.parse(fs.readFileSync(file.replace(/\.sql$/, ".json"), "utf8")) as { tables: Record<string, Row[]> };
const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
const HISTORY = "_prisma_migrations";

const local = ["localhost", "127.0.0.1", "::1"].includes(new URL(url).hostname);
const c = new pg.Client({ connectionString: url, ...(local ? {} : { ssl: { rejectUnauthorized: false } }) });
await c.connect();
const tables = async () =>
  (await c.query(`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`)).rows.map(
    (r) => r.table_name as string
  );
if ((await tables()).length > 0) {
  console.error("That database already has tables. Restore only into a new, empty one. Nothing was changed.");
  await c.end();
  process.exit(1);
}

// Only the migrations the backed-up database had: its rows must fit its own shape.
const history = backup.tables[HISTORY] ?? [];
const done = new Set(history.filter((m) => m.finished_at && !m.rolled_back_at).map((m) => String(m.migration_name)));
const dir = path.join(process.cwd(), "prisma", "migrations");
const folders = fs
  .readdirSync(dir)
  .filter((d) => done.has(d) && fs.existsSync(path.join(dir, d, "migration.sql")))
  .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
for (const d of folders) await c.query(fs.readFileSync(path.join(dir, d, "migration.sql"), "utf8"));

// A table left in the database by an old experiment has no migration here. Keep
// its rows, as plain text, rather than fail or drop them quietly.
const have = new Set(await tables());
const asText = new Set<string>();
for (const [t, rows] of Object.entries(backup.tables)) {
  if (t === HISTORY || have.has(t) || rows.length === 0) continue;
  await c.query(`CREATE TABLE ${q(t)} (${Object.keys(rows[0]).map((k) => `${q(k)} text`).join(", ")})`);
  asText.add(t);
  console.log(`Note: ${t} is not part of the app; its ${rows.length} row(s) are kept as text.`);
}

await c.query(sql);

await c.query(`CREATE TABLE ${q(HISTORY)} (
  "id" varchar(36) PRIMARY KEY, "checksum" varchar(64) NOT NULL, "finished_at" timestamptz, "migration_name" varchar(255) NOT NULL,
  "logs" text, "rolled_back_at" timestamptz, "started_at" timestamptz NOT NULL DEFAULT now(), "applied_steps_count" integer NOT NULL DEFAULT 0)`);
for (const m of history) {
  const cols = Object.keys(m);
  await c.query(`INSERT INTO ${q(HISTORY)} (${cols.map(q).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(m));
}

// Read back the way backup-db.mts wrote the .json, so equal data gives equal text.
const jsonTypes = {
  getTypeParser: (oid: number, format?: string) =>
    [1082, 1114].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, format as "text"),
};
const canon = (rows: Row[], text: boolean) =>
  rows
    .map((r) =>
      JSON.stringify(
        Object.keys(r)
          .sort()
          .map((k) => {
            const v = Buffer.isBuffer(r[k]) ? { bytea_hex: (r[k] as Buffer).toString("hex") } : r[k];
            // A table kept as text holds true as "t"; everything else compares as is.
            return [k, text && v !== null ? String(v).replace(/^true$/, "t").replace(/^false$/, "f") : v];
          })
      )
    )
    .sort()
    .join("\n");

let wrong = 0;
let rowsChecked = 0;
for (const [t, rows] of Object.entries(backup.tables)) {
  if (!have.has(t) && !asText.has(t) && t !== HISTORY) continue; // an empty leftover table
  const got = (await c.query({ text: `select * from ${q(t)}`, types: jsonTypes })).rows as Row[];
  rowsChecked += got.length;
  if (canon(got, asText.has(t)) !== canon(rows, asText.has(t))) {
    wrong++;
    console.error(`${t}: does not match the backup (${rows.length} rows there, ${got.length} restored)`);
  }
}
await c.end();
console.log(
  wrong
    ? `${wrong} table(s) do not match.`
    : `Restored: ${folders.length} migrations, ${Object.keys(backup.tables).length} tables, ${rowsChecked} rows. Every value matches the backup.`
);
process.exit(wrong ? 1 : 0);
