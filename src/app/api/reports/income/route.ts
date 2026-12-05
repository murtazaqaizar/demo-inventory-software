import { withPermission } from "@/lib/guards";

// Reports endpoint (spec feature 27/30): owner, or staff with the Reports switch. Placeholder payload until Step 13
// implements the real income statement — the point here is the server-side gate:
// anyone else gets a 403 even if they hit the API directly.
export const GET = withPermission("reports", () => {
  return Response.json({
    ok: true,
    statement: "income-statement-placeholder",
    note: "Real figures land in Step 13.",
  });
});
