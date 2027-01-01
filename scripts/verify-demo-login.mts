/**
 * Demo logins: created by the owner only, open only the demo pages, and stop at
 * their end time everywhere a login is accepted.
 *
 *   npm run verify:demo-login
 *
 * Runs the real server actions, writes its own logins and removes them at the
 * end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:demo-login only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.TZ = "Asia/Karachi"; // as src/instrumentation.ts does

const { prisma } = await import("../src/lib/prisma.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { authenticateMcpRequest, sha256Hex } = await import("../src/lib/mcp/oauth.js");
const { requireUserApi } = await import("../src/lib/guards.js");
const { checkPassword, isExpired } = await import("../src/lib/login-guard.js");
const { dateInputValue, dateTimeLabel } = await import("../src/lib/dates.js");
const { DEMO_PERMISSIONS, can } = await import("../src/lib/permissions.js");
const { createDemoLogin, extendDemoLogin } = await import("../src/app/(app)/users/actions.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

// Outside a web request Next's page refresh throws after the save has finished,
// so results are judged by the database (see verify-safety).
const realError = console.error;
console.error = (...a: unknown[]) => {
  if (!a.some((x) => String(x).includes("static generation store missing"))) realError(...a);
};

const TAG = `zzdemo${randomBytes(3).toString("hex")}`;
const PASSWORD = randomBytes(9).toString("base64url");
const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};
const HOUR = 3_600_000;

try {
  const make = (username: string, role: "OWNER" | "STAFF") =>
    prisma.user.create({ data: { name: TAG, username, passwordHash: "x", role, mcpEnabled: true } });
  const owner = await make(`${TAG}-owner`, "OWNER");
  const staff = await make(`${TAG}-staff`, "STAFF");
  const as = <T,>(u: typeof owner, fn: () => Promise<T>) =>
    runWithMcpActor({ id: u.id, name: u.name, username: u.username, role: u.role } as unknown as Parameters<typeof runWithMcpActor>[0], fn) as Promise<T>;
  const find = (username: string) => prisma.user.findUnique({ where: { username } });
  const input = (over: Record<string, string> = {}) => form({ clientName: `${TAG} Traders`, password: PASSWORD, validFor: "48h", ...over });

  console.log("\nCreating");
  await as(staff, () => createDemoLogin(input()));
  check("staff can't create one", await find(`${TAG}-traders`), null);
  const before = Date.now();
  await as(owner, () => createDemoLogin(input()));
  const made = (await find(`${TAG}-traders`))!;
  check("staff role, AI off, demo pages only", [made.role, made.mcpEnabled, made.permissions], ["STAFF", false, DEMO_PERMISSIONS]);
  check("ends in 48 hours", Math.abs(made.expiresAt!.getTime() - before - 48 * HOUR) < 60_000, true);
  check("password is stored scrambled, and works", [made.passwordHash.includes(PASSWORD), await bcrypt.compare(PASSWORD, made.passwordHash)], [false, true]);
  const access = { role: made.role, permissions: DEMO_PERMISSIONS };
  check("no reports, purchases, costs, cash, ledger or import",
    (["reports", "purchases", "costs", "cashBank", "stockLedger", "productImport"] as const).some((k) => can(access, k)), false);

  await as(owner, () => createDemoLogin(input({ validFor: "24h" })));
  check("same client again gets its own name", !!(await find(`${TAG}-traders-2`)), true);

  const tomorrow = dateInputValue(new Date(Date.now() + 24 * HOUR));
  await as(owner, () => createDemoLogin(input({ clientName: `${TAG} dated`, validFor: "date", untilDate: tomorrow })));
  const dated = (await find(`${TAG}-dated`))!;
  check("a date lasts to the end of that day, shop time", dated.expiresAt!.toISOString(), new Date(`${tomorrow}T23:59:59.999+05:00`).toISOString());

  const refused = async (over: Record<string, string>) => (await as(owner, () => createDemoLogin(input({ clientName: `${TAG} bad`, ...over })))).ok;
  check("refused: past date, no date, short password, unknown length",
    [await refused({ validFor: "date", untilDate: "2020-01-01" }), await refused({ validFor: "date" }), await refused({ password: "short" }), await refused({ validFor: "99y" })],
    [false, false, false, false]);
  check("and none of those made a login", await find(`${TAG}-bad`), null);
  check("time label", dateTimeLabel(new Date("2026-12-31T17:30:00Z")).replace(/\s/g, " "), "31 Dec 2026, 10:30 PM");

  console.log("\nEnding");
  const token = randomBytes(32).toString("hex");
  await prisma.user.update({ where: { id: made.id }, data: { mcpEnabled: true } });
  await prisma.oAuthToken.create({
    data: {
      familyId: TAG, accessTokenHash: sha256Hex(token), refreshTokenHash: sha256Hex(token + "r"), clientId: TAG, clientName: TAG,
      userId: made.id, expiresAt: new Date(Date.now() + HOUR), refreshExpiresAt: new Date(Date.now() + HOUR),
    },
  });
  const ai = async () => !!(await authenticateMcpRequest(new Request("http://localhost/api/mcp", { headers: { authorization: `Bearer ${token}` } })));
  const allowed = () => as(made, () => requireUserApi().then(() => true, () => false));
  check("before the end: app and AI both work", [await allowed(), await ai()], [true, true]);
  await prisma.user.update({ where: { id: made.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  check("after the end: app and AI both refuse", [await allowed(), await ai()], [false, false]);
  const tried = await checkPassword(made.username, PASSWORD);
  check("right password, but seen as ended", tried && isExpired(tried), true);
  check("the activity log doesn't call that signed in",
    (await prisma.auditLog.findFirst({ where: { entityId: made.id, action: "LOGIN" } }))?.summary, `${made.username} tried to sign in after the login ended`);
  check("a login without an end time never ends", isExpired(owner), false);

  console.log("\nAdding 24 hours");
  await as(staff, () => extendDemoLogin(form({ userId: made.id })));
  check("staff can't", await allowed(), false);
  await as(owner, () => extendDemoLogin(form({ userId: made.id })));
  const longer = (await find(made.username))!.expiresAt!.getTime();
  check("an ended login runs 24 hours from now, and works again", [Math.abs(longer - Date.now() - 24 * HOUR) < 60_000, await allowed()], [true, true]);
  await as(owner, () => extendDemoLogin(form({ userId: made.id })));
  check("a running one gets 24 hours on top", (await find(made.username))!.expiresAt!.getTime() - longer, 24 * HOUR);
  await as(owner, () => extendDemoLogin(form({ userId: staff.id })));
  check("a normal login is never given an end time", (await find(staff.username))!.expiresAt, null);
} finally {
  const ids = (await prisma.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { entityId: { in: ids } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } }); // tokens go with them
  await prisma.$disconnect();
}
console.log(failures ? `\n${failures} FAILED` : "\nAll demo login checks pass");
process.exit(failures ? 1 : 0);
