// Stands in for src/auth.ts while verify-access-fixes runs: says which login the browser
// has. The real permission checks (src/lib/guards.ts) then run on it. Never used by the app.
module.exports = { auth: async () => ({ user: globalThis.__accessBrowser.user }) };
