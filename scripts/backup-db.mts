/**
 * Backup of the database this project's .env points at (accounting P13).
 *
 *   npm run db:backup                 → ../backups/<name>-<time>.sql + .json
 *   npm run db:backup -- D:/backups   → into that folder
 *
 * READ ONLY: one consistent snapshot (REPEATABLE READ, READ ONLY); nothing in
 * the database is written. The .sql file reloads every table into an empty
 * database that has had `npx prisma migrate deploy` run on it, and resets the
 * bill / quotation / purchase number counters. Keep the files off the server —
 * they hold customer data, so never commit them.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const host = new URL(url).hostname;
const local = ["localhost", "127.0.0.1", "::1"].includes(host);
const outDir = path.resolve(process.argv[2] ?? path.join(process.cwd(), "..", "backups"));
fs.mkdirSync(outDir, { recursive: true });

const c = new pg.Client({ connectionString: url, ...(local ? {} : { ssl: { rejectUnauthorized: false } }) });
await c.connect();
await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");

const tables = (
  await c.query(`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name`)
).rows.map((r) => r.table_name as string);
const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
const lit = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (Buffer.isBuffer(v)) return "'" + String.fromCharCode(92) + "x" + v.toString("hex") + "'::bytea";
  if (v instanceof Date) return `'${v.toISOString()}'`;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "object") return c.escapeLiteral(JSON.stringify(v));
  return c.escapeLiteral(String(v));
};

let sql = `-- Backup of ${host} at ${new Date().toISOString()}\n-- Restore: empty DB -> npx prisma migrate deploy -> run this file.\nBEGIN;\nSET session_replication_role = replica;\n`;
const counts: Record<string, number> = {};
const json: Record<string, unknown[]> = {};
for (const t of tables) {
  const { rows, fields } = await c.query(`select * from ${q(t)}`);
  counts[t] = rows.length;
  json[t] = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? { bytea_hex: v.toString("hex") } : v])));
  if (t === "_prisma_migrations" || rows.length === 0) continue;
  const cols = fields.map((f) => q(f.name)).join(", ");
  sql += `\n-- ${t}: ${rows.length} rows\nDELETE FROM ${q(t)};\n`;
  for (const r of rows) sql += `INSERT INTO ${q(t)} (${cols}) VALUES (${fields.map((f) => lit(r[f.name])).join(", ")});\n`;
}
const seqs = (
  await c.query(
    `select table_name, column_name, pg_get_serial_sequence(format('%I', table_name), column_name) seq from information_schema.columns where table_schema='public' and column_default like 'nextval%'`
  )
).rows;
for (const s of seqs) if (s.seq) sql += `SELECT setval('${s.seq}', COALESCE((SELECT MAX(${q(s.column_name)}) FROM ${q(s.table_name)}), 0) + 1, false);\n`;
sql += `SET session_replication_role = DEFAULT;\nCOMMIT;\n`;
await c.query("ROLLBACK");
await c.end();

const name = path.basename(process.cwd()).replace(/-inventory-software$/, "");
const base = path.join(outDir, `${name}-${local ? "local" : "live"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
fs.writeFileSync(base + ".sql", sql);
fs.writeFileSync(base + ".json", JSON.stringify({ takenAt: new Date().toISOString(), host, counts, tables: json }));
console.log(`Backup written:\n  ${base}.sql\n  ${base}.json`);
console.log(`Rows: ${Object.entries(counts).filter(([t]) => t !== "_prisma_migrations").map(([t, n]) => `${t} ${n}`).join(", ")}`);
