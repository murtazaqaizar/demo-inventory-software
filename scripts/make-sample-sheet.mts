/**
 * Writes a realistic, filled-in 50-row product sheet to show a client what the
 * import file looks like — and to try the import on the demo.
 *
 *   npm run import:sample
 *
 * Output: import-data/sample-products.xlsx (git-ignored). Same three sheets as
 * the template the app offers (Products / How to fill / Your lists), but with the
 * Products sheet filled in. "Your lists" is read from the database (read-only),
 * and the finished sheet is checked with the import rules before it is written,
 * so it is known to import cleanly into THIS database.
 */
import "dotenv/config";
import { join } from "node:path";
import writeExcelFile from "write-excel-file/node";

const { prisma } = await import("../src/lib/prisma.ts");
const { templateSheets } = await import("../src/lib/sheet-file.ts");
const { planImport, templateHeaders } = await import("../src/lib/product-import.ts");
const { loadCatalog } = await import("../src/lib/product-import-db.ts");

type Row = (string | number)[];
// category, unit, brand, model, size, variant, color, specification, opening_stock, cost_rs, low_stock
const r = (...cells: Row): Row => cells;
const products: Row[] = [
  // Power tools — by the piece
  r("Angle Grinder", "Piece", "Bosch", "GWS 600", "4 inch", "", "", "670W, 11000 rpm", 8, 9800, 2),
  r("Angle Grinder", "", "Makita", "9553NB", "4 inch", "", "", "710W, 11000 rpm", 6, 11500, 2),
  r("Angle Grinder", "", "Total", "TG1071006", "4 inch", "", "", "710W, with side handle", 12, 6200, 3),
  r("Angle Grinder", "", "Ingco", "AG8508", "4 inch", "", "", "850W", 10, 5900, 3),
  r("Angle Grinder", "", "Bosch", "GWS 2000", "7 inch", "", "", "2000W, 8500 rpm", 3, 24500, 1),
  r("Drill Machine", "Piece", "Bosch", "GSB 550", "13mm", "Impact", "", "550W, reversible", 7, 8900, 2),
  r("Drill Machine", "", "Makita", "HP1630", "13mm", "Impact", "", "710W, reversible", 5, 12800, 2),
  r("Drill Machine", "", "Total", "TG1061356", "13mm", "Impact", "", "680W", 9, 5400, 3),
  r("Drill Machine", "", "Ingco", "CDLI12415", "10mm", "Cordless", "", "12V, 2 batteries", 4, 9900, 1),
  r("Cordless Screwdriver", "Piece", "Bosch", "GO 2", "", "", "", "3.6V, USB charging", 6, 7600, 2),
  r("Heat Gun", "Piece", "Total", "TB20036", "", "", "", "2000W, 2 heat settings", 5, 3900, 2),
  r("Jigsaw", "Piece", "Makita", "4329", "", "", "", "450W, variable speed", 3, 13900, 1),
  // Discs & blades — by the piece
  r("Cutting Disc", "Piece", "Bosch", "Inox", "4 inch", "1.0mm", "", "For steel and stainless", 400, 95, 100),
  r("Cutting Disc", "", "Makita", "A-85123", "4 inch", "1.2mm", "", "For metal", 300, 80, 100),
  r("Cutting Disc", "", "Total", "TAC2211001", "4 inch", "1.2mm", "", "", 500, 55, 150),
  r("Cutting Disc", "", "Bosch", "Expert", "7 inch", "3.0mm", "", "For metal", 120, 260, 40),
  r("Grinding Disc", "Piece", "Bosch", "Standard", "4 inch", "6.0mm", "", "For metal", 150, 160, 50),
  r("Flap Disc", "Piece", "Total", "TAC631151", "4 inch", "80 grit", "", "Zirconia", 200, 120, 60),
  r("Flap Disc", "", "Total", "TAC631152", "4 inch", "120 grit", "", "Zirconia", 150, 120, 60),
  r("Wood Saw Blade", "Piece", "Bosch", "Optiline", "7 inch", "40 teeth", "", "For wood", 25, 1850, 5),
  // Wire — by the meter, stock per color
  r("Electric Wire", "Meter", "Pakistan Cables", "", "7/29", "", "Red", "Copper, PVC insulated", 900, 92, 200),
  r("Electric Wire", "", "Pakistan Cables", "", "7/29", "", "Black", "Copper, PVC insulated", 900, 92, 200),
  r("Electric Wire", "", "Pakistan Cables", "", "7/29", "", "Green", "Copper, PVC insulated", 450, 92, 200),
  r("Electric Wire", "", "Pakistan Cables", "", "3/29", "", "Red", "Copper, PVC insulated", 1200, 48, 300),
  r("Electric Wire", "", "Pakistan Cables", "", "3/29", "", "Black", "Copper, PVC insulated", 1200, 48, 300),
  r("Electric Wire", "", "Fast Cables", "", "7/36", "", "Red", "Copper, PVC insulated", 600, 135, 150),
  r("Electric Wire", "", "Fast Cables", "", "7/36", "", "Black", "Copper, PVC insulated", 600, 135, 150),
  // Pipe — by the foot, stock per color
  r("PVC Pipe", "Feet", "Dadex", "", "1 inch", "Class B", "Grey", "Pressure pipe", 800, 38.5, 200),
  r("PVC Pipe", "", "Dadex", "", "1 inch", "Class B", "White", "Pressure pipe", 500, 38.5, 200),
  r("PVC Pipe", "", "Dadex", "", "2 inch", "Class B", "Grey", "Pressure pipe", 400, 82, 100),
  r("PVC Pipe", "", "Popular", "", "1/2 inch", "Class B", "Grey", "Pressure pipe", 1000, 21, 250),
  r("Conduit Pipe", "Feet", "Popular", "", "3/4 inch", "", "White", "For wiring", 1500, 14, 300),
  // Hand tools — by the piece
  r("Measuring Tape", "Piece", "Stanley", "STHT33989", "5m", "", "", "Auto lock", 40, 950, 10),
  r("Measuring Tape", "", "Total", "TMT126051", "5m", "", "", "", 60, 420, 15),
  r("Measuring Tape", "", "Stanley", "STHT33994", "8m", "", "", "Auto lock", 25, 1450, 8),
  r("Screwdriver Set", "Piece", "Total", "THT250606", "", "6 pieces", "", "CR-V steel", 30, 750, 8),
  r("Screwdriver Set", "", "Ingco", "HKSD0658", "", "6 pieces", "", "", 30, 640, 8),
  r("Plier", "Piece", "Stanley", "84-055", "8 inch", "Combination", "", "", 45, 1150, 10),
  r("Plier", "", "Total", "THT110806", "8 inch", "Combination", "", "", 60, 520, 15),
  r("Plier", "", "Total", "THT220606", "6 inch", "Long nose", "", "", 40, 480, 10),
  r("Hammer", "Piece", "Stanley", "51-163", "16 oz", "Claw", "", "Fibreglass handle", 20, 1650, 5),
  r("Hammer", "", "Total", "THT73166", "16 oz", "Claw", "", "", 35, 780, 8),
  r("Spirit Level", "Piece", "Total", "TMT2246", "24 inch", "", "", "3 vials", 15, 1100, 4),
  r("Allen Key Set", "Piece", "Ingco", "HHK11091", "", "9 pieces", "", "1.5–10mm", 25, 560, 6),
  // Safety — by the piece
  r("Safety Gloves", "Piece", "Ingco", "HGVK05", "Large", "", "", "Cotton, PVC dots", 200, 95, 50),
  r("Safety Goggles", "Piece", "Total", "TSP304", "", "", "", "Anti-scratch", 80, 260, 20),
  r("Safety Helmet", "Piece", "Total", "TSP2601", "", "", "Yellow", "ABS shell", 30, 650, 8),
  r("Safety Helmet", "", "Total", "TSP2601", "", "", "White", "ABS shell", 20, 650, 8),
  r("Dust Mask", "Piece", "3M", "8210", "", "N95", "", "Box price per piece", 300, 120, 80),
  r("Ear Plugs", "Piece", "3M", "1100", "", "", "", "Foam, pair", 250, 45, 60),
];

try {
  const catalog = await loadCatalog();
  // Shop first (as the app lists them): the sample's stock goes under Shop.
  const locNames = [...catalog.locations]
    .sort((a, b) => Number(b.id === "loc_shop") - Number(a.id === "loc_shop") || a.name.localeCompare(b.name))
    .map((l) => l.name);
  const [cats, units] = await Promise.all([
    prisma.category.findMany({ orderBy: { name: "asc" }, select: { name: true, unit: { select: { short: true } } } }),
    prisma.unit.findMany({ orderBy: { name: "asc" }, select: { name: true, short: true, decimals: true } }),
  ]);
  const sheets = templateSheets({
    units,
    categories: cats.map((c) => ({ name: c.name, unit: c.unit.short })),
    brands: catalog.brands.map((b) => b.name).sort(),
    colors: catalog.colors.map((c) => c.name).sort(),
    locations: locNames,
  });
  // The rows above hold one opening-stock figure (position 8). The template has a
  // stock column per location: that figure goes under the first one (Shop), the
  // others are left blank — so the sample matches the template the app offers.
  const headers = templateHeaders(locNames);
  const nLoc = Math.max(1, locNames.length);
  const perLocation = products.map((r) => [...r.slice(0, 8), r[8], ...Array(nLoc - 1).fill(""), ...r.slice(9)]);
  sheets[0].data = [headers, ...perLocation];

  // Check it with the real rules against this database before handing it out.
  const plan = planImport(
    { headers, rows: perLocation.map((cells, i) => ({ line: i + 2, cells: cells.map(String) })) },
    catalog
  );
  console.log(`Check: ${JSON.stringify(plan.summary)}  canImport=${plan.canImport}`);
  for (const row of plan.rows.filter((x) => x.status !== "new")) console.log(`  row ${row.line} ${row.status}: ${row.messages.join(" | ")}`);
  if (plan.summary.errorRows) {
    console.error("Not written: fix the rows above first.");
    process.exitCode = 1;
  } else {
    const out = join(process.cwd(), "import-data", "sample-products.xlsx");
    await writeExcelFile(sheets).toFile(out);
    console.log(`Wrote ${out}\n  ${products.length} rows → ${plan.summary.newProducts} products`);
  }
} finally {
  await prisma.$disconnect();
}
