// Stands in for src/lib/guards.ts while a verify script (verify-safety and others) runs: every
// permission check answers with the test's own owner login. Never used by the app.
const who = async () => ({ ...globalThis.__safetySignedIn.user, access: { role: "OWNER", permissions: [] } });
class ForbiddenError extends Error {}
module.exports = { ForbiddenError, requireUserApi: who, requireOwnerApi: who, requirePermApi: who, requirePage: who, requireOwnerPage: who };
