"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { PRODUCT_BRAND, PRODUCT_INCLUDE, UNIT_FIELDS, listLocations, nextProductCode } from "@/lib/products";
import { readOpenings } from "@/lib/opening-stock";
import { productLabel } from "@/lib/product-label";
import { requirePermApi } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { rupeesToPaisa } from "@/lib/money";
import { audit } from "@/lib/audit";
import { PIECE, formatQtyUnit, qtyError, toMilli, unitOf, type Unit } from "@/lib/qty";
import { colorsOf, lineColorError, stockKey } from "@/lib/variants";
import { getColorStockMap } from "@/lib/stock";
import { SHOP_LOCATION_ID } from "@/lib/locations";
import { ADD_STOCK_REASON } from "@/lib/stock-entries";
import { lockProducts } from "@/lib/stock-lock";
import { TX_OPTIONS } from "@/lib/tx";

// Quantities arrive as typed text ("16000", "2.5") in the category's unit and are
// stored as thousandths (src/lib/qty.ts). Blank = 0.
const qtyText = z.string().optional().transform((s) => (s && s.trim() ? toMilli(s) : 0));

const productFields = {
  size: z.string().optional(),
  variant: z.string().optional(),
  categoryId: z.string().min(1, "Pick a category"),
  // Brand / model / specification (client C, 2026-11-30). Blank brandId = no brand.
  brandId: z.string().optional(),
  model: z.string().max(60, "Keep the model under 60 characters").optional(),
  specification: z.string().max(200, "Keep the specification under 200 characters").optional(),
  minStock: qtyText,
};

const productSchema = z.object({
  ...productFields,
  initialCostRs: z.coerce.number().min(0).default(0),
});

export type ActionResult = { ok: boolean; error?: string; message?: string };

// Color variants ticked on the form (checkboxes named "colorIds"), kept only if they
// are in the shop's list — a stale form can't attach a deleted color.
async function chosenColorIds(formData: FormData): Promise<string[]> {
  const ids = [...new Set(formData.getAll("colorIds").map(String).filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await prisma.color.findMany({ where: { id: { in: ids } }, select: { id: true } });
  return rows.map((r) => r.id);
}

// The unit a product is counted in comes from its category; none = by the piece.
async function unitForCategory(categoryId: string | null): Promise<Unit> {
  if (!categoryId) return PIECE;
  const c = await prisma.category.findUnique({ where: { id: categoryId }, select: { unit: { select: UNIT_FIELDS } } });
  return c?.unit ?? PIECE;
}

// The brand picked on the form, checked against the shop's list so a stale form
// can't attach a deleted brand. Blank = no brand.
async function chosenBrandId(raw: string | undefined): Promise<{ brandId: string | null } | { error: string }> {
  const id = (raw ?? "").trim();
  if (!id) return { brandId: null };
  const hit = await prisma.brand.findUnique({ where: { id }, select: { id: true } });
  return hit ? { brandId: hit.id } : { error: "That brand no longer exists. Refresh the page." };
}

// What tells one product apart from another. Everything but categoryId is optional.
type Identity = {
  categoryId: string;
  brandId: string | null;
  model: string | null;
  size: string | null;
  variant: string | null;
};

// Products have no name of their own (client B, 2026-10-08): the category is the
// product, and brand + model + size + variant tell items apart. `Product.name` stores
// the category's name so every screen, search and report keeps reading it unchanged;
// renaming a category renames its products (categories/actions.ts).
async function nameAndClash(id: Identity, exceptId?: string): Promise<{ name: string } | { error: string }> {
  const category = await prisma.category.findUnique({ where: { id: id.categoryId }, select: { name: true } });
  if (!category) return { error: "That category no longer exists. Refresh the page." };
  // Same category + brand + model + size + variant would print identically on a
  // bill. Text compares ignoring case ("GWS 600" = "gws 600"); blank matches blank.
  const sameText = (v: string | null) => (v ? { equals: v, mode: "insensitive" as const } : null);
  const twin = await prisma.product.findFirst({
    where: {
      active: true,
      categoryId: id.categoryId,
      brandId: id.brandId,
      model: sameText(id.model),
      size: sameText(id.size),
      variant: sameText(id.variant),
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { code: true, ...PRODUCT_BRAND },
  });
  if (twin) {
    const label = productLabel({ name: category.name, brand: twin.brand, model: id.model, size: id.size, variant: id.variant });
    return {
      error: `${label} already exists (${twin.code}). Change the brand, model, size or variant to tell them apart.`,
    };
  }
  return { name: category.name };
}

function clean(s: string | undefined) {
  const t = (s ?? "").trim();
  return t ? t : null;
}

export async function createProduct(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("productEdit");
    const parsed = productSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    }
    const d = parsed.data;
    const categoryId = clean(d.categoryId);
    const unit = await unitForCategory(categoryId);
    const colorIds = await chosenColorIds(formData);

    // Opening stock: one box per color (or one, without colors) per location
    // (client C: "50 in the shop, 500 in the warehouse"). See src/lib/opening-stock.ts.
    const locations = await listLocations();
    const locationName = new Map(locations.map((l) => [l.id, l.name]));
    const openings = readOpenings((n) => formData.get(n) as string | null, colorIds, locations.map((l) => l.id)).map((o) => ({
      ...o,
      qtyMilli: toMilli(o.text),
    }));
    // Opening stock is a stock count, so it needs the same switch as Adjust.
    if (openings.some((o) => o.qtyMilli !== 0) && !can(user.access, "productStock")) {
      return { ok: false, error: "You can't enter stock. Leave the opening stock at 0, or ask the owner." };
    }
    for (const o of openings) {
      const e = qtyError(o.qtyMilli, unit, { allowZero: true });
      if (e) return { ok: false, error: `Opening stock${locations.length > 1 ? ` in ${locationName.get(o.locationId)}` : ""}: ${e}` };
    }
    const minErr = qtyError(d.minStock, unit, { allowZero: true });
    if (minErr) return { ok: false, error: `Low-stock level: ${minErr}` };

    const brand = await chosenBrandId(d.brandId);
    if ("error" in brand) return { ok: false, error: brand.error };
    const identity = { categoryId: categoryId!, brandId: brand.brandId, model: clean(d.model), size: clean(d.size), variant: clean(d.variant) };
    const named = await nameAndClash(identity);
    if ("error" in named) return { ok: false, error: named.error };

    const code = await nextProductCode();
    await prisma.product.create({
      data: {
        code,
        name: named.name,
        size: identity.size,
        variant: identity.variant,
        brandId: identity.brandId,
        model: identity.model,
        specification: clean(d.specification),
        categoryId,
        colors: colorIds.length ? { create: colorIds.map((colorId) => ({ colorId })) } : undefined,
        minStockMilli: d.minStock,
        latestCostPaisa: rupeesToPaisa(d.initialCostRs),
        // First stock count (spec feature 34 note) recorded as an ADJUST movement.
        movements: openings.some((o) => o.qtyMilli > 0)
          ? {
              create: openings
                .filter((o) => o.qtyMilli > 0)
                .map((o) => ({
                  type: "ADJUST" as const,
                  qtyMilli: o.qtyMilli,
                  colorId: o.colorId,
                  locationId: o.locationId,
                  unitCostPaisa: rupeesToPaisa(d.initialCostRs),
                  reason: "Opening stock count",
                })),
            }
          : undefined,
      },
    });

    revalidatePath("/products");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

const movementSchema = z.object({
  productId: z.string().min(1),
  colorId: z.string().optional(), // required when the product has colors
  kind: z.enum(["ADJUST", "RETURN_IN", "SAMPLE_OUT", "ADD_STOCK"], "Choose what you want to do first"),
  qty: z.string().min(1, "Enter a quantity"),
  locationId: z.string().optional(), // where (client C); blank = Shop
  reason: z.string().optional(),
});

// One control for the four hand-entered movements:
//  - RETURN_IN: customer return back into stock (feature 6) → +qty
//  - SAMPLE_OUT: free sample / bonus (feature 18) → −qty, cost still captured
//  - ADJUST: manual correction → signed qty
//  - ADD_STOCK: stock without a purchase (client request 2027-01-01) → saved
//    as opening stock, so money and profit don't change. A minus quantity takes
//    back a wrong entry, never more than was added this way: otherwise it could
//    hide a real loss.
export async function recordMovement(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("productStock");
    const parsed = movementSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { productId, colorId: rawColorId, kind, qty, reason, locationId } = parsed.data;
    const colorId = rawColorId || null;
    const location = await prisma.location.findUnique({
      where: { id: locationId || SHOP_LOCATION_ID },
      select: { id: true, name: true },
    });
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };

    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: PRODUCT_INCLUDE,
    });
    if (!product) return { ok: false, error: "Product not found" };
    const unit = unitOf(product);
    const colors = colorsOf(product);
    const ce = lineColorError(product.name, colors.map((c) => c.id), colorId);
    if (ce) return { ok: false, error: ce };
    const colorName = colors.find((c) => c.id === colorId)?.name;

    const milli = toMilli(qty);
    const e = qtyError(Math.abs(milli), unit);
    if (e) return { ok: false, error: e };

    const delta =
      kind === "RETURN_IN" ? Math.abs(milli) : kind === "SAMPLE_OUT" ? -Math.abs(milli) : milli;

    const defaultReason =
      kind === "RETURN_IN"
        ? "Customer return"
        : kind === "SAMPLE_OUT"
          ? "Free sample / bonus"
          : kind === "ADD_STOCK"
            ? delta > 0
              ? "Stock added"
              : "Added stock taken back"
            : "Manual adjustment";

    const refused = await prisma.$transaction(async (tx) => {
      if (kind === "ADD_STOCK" && delta < 0) {
        await lockProducts(tx, [productId]);
        const added = await tx.stockMovement.aggregate({
          where: { productId, colorId, locationId: location.id, type: "ADJUST", reason: ADD_STOCK_REASON },
          _sum: { qtyMilli: true },
        });
        const left = added._sum.qtyMilli ?? 0;
        if (left + delta < 0) {
          return left > 0
            ? `Only ${formatQtyUnit(left, unit)} was added here with Add stock, so you can't take back more than that. For broken or lost goods use Adjust ±.`
            : "No stock was added here with Add stock, so there is nothing to take back. For broken or lost goods use Adjust ±.";
        }
        // Some of it may have been sold since: never take back what isn't there.
        const here = await tx.stockMovement.aggregate({
          where: { productId, colorId, locationId: location.id },
          _sum: { qtyMilli: true },
        });
        const onShelf = Math.max(0, here._sum.qtyMilli ?? 0);
        if (onShelf + delta < 0) {
          return `Only ${formatQtyUnit(onShelf, unit)} is left here, so you can't take back more than that. The rest was already sold or moved.`;
        }
      }
      await tx.stockMovement.create({
        data: {
          productId,
          type: kind === "ADD_STOCK" ? "ADJUST" : kind,
          qtyMilli: delta,
          colorId,
          locationId: location.id,
          // cost captured so profit stays honest even on samples/returns (feature 18)
          unitCostPaisa: product.latestCostPaisa,
          reason: kind === "ADD_STOCK" ? ADD_STOCK_REASON : reason || defaultReason,
        },
      });
      return null;
    }, TX_OPTIONS);
    if (refused) return { ok: false, error: refused };

    await audit(
      { id: user.id, username: user.username },
      "STOCK_MOVEMENT",
      "Product",
      productId,
      `${defaultReason}: ${delta > 0 ? "+" : "−"}${formatQtyUnit(Math.abs(delta), unit)} of ${product.name}${colorName ? ` (${colorName})` : ""}` +
        `${location.id !== SHOP_LOCATION_ID ? ` in ${location.name}` : ""}${reason ? ` — ${reason}` : ""}`
    );

    revalidatePath("/products");
    revalidatePath("/");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

// --- Edit an existing product (client request) ----------------------------
const editSchema = z.object({
  productId: z.string().min(1),
  ...productFields,
  latestCostRs: z.coerce.number().min(0).optional(),
});

export async function updateProduct(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("productEdit");
    const parsed = editSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const d = parsed.data;

    const existing = await prisma.product.findUnique({
      where: { id: d.productId },
      include: PRODUCT_INCLUDE,
    });
    if (!existing) return { ok: false, error: "Product not found" };

    // Colors: a color can only be removed when none of it is in stock, and a
    // product holding stock without colors can't switch to colors (that stock
    // would belong to no color). Zero it first with Adjust.
    const newColorIds = await chosenColorIds(formData);
    const oldColors = colorsOf(existing);
    const removed = oldColors.filter((c) => !newColorIds.includes(c.id));
    const added = newColorIds.filter((id) => !oldColors.some((c) => c.id === id));
    if (removed.length || added.length) {
      const cs = await getColorStockMap([existing.id]);
      const stillHeld = removed.filter((c) => (cs.get(stockKey(existing.id, c.id)) ?? 0) !== 0);
      if (stillHeld.length) {
        return {
          ok: false,
          error: `${stillHeld.map((c) => c.name).join(", ")} still has stock. Bring it to zero with Adjust before removing the color.`,
        };
      }
      if (oldColors.length === 0 && added.length && (cs.get(stockKey(existing.id, null)) ?? 0) !== 0) {
        return {
          ok: false,
          error: "This product has stock that isn't assigned to a color. Bring it to zero with Adjust, then add colors and enter each color's stock.",
        };
      }
    }

    const categoryId = clean(d.categoryId);
    const oldUnit = unitOf(existing);
    const newUnit = await unitForCategory(categoryId);

    // Moving to a category with a different unit would reinterpret the stock already
    // counted (200 pieces would become 200 m). Only allowed before any stock moves.
    if (newUnit.short !== oldUnit.short) {
      const history = await prisma.stockMovement.count({ where: { productId: d.productId } });
      if (history > 0) {
        return {
          ok: false,
          error: `This product's stock is counted in ${oldUnit.name} (${oldUnit.short}), so it can only move to a category with the same unit. Add a new product for the ${newUnit.name} version instead.`,
        };
      }
    }
    const minErr = qtyError(d.minStock, newUnit, { allowZero: true });
    if (minErr) return { ok: false, error: `Low-stock level: ${minErr}` };

    const brand = await chosenBrandId(d.brandId);
    if ("error" in brand) return { ok: false, error: brand.error };
    const identity = { categoryId: categoryId!, brandId: brand.brandId, model: clean(d.model), size: clean(d.size), variant: clean(d.variant) };
    const named = await nameAndClash(identity, d.productId);
    if ("error" in named) return { ok: false, error: named.error };

    await prisma.product.update({
      where: { id: d.productId },
      data: {
        name: named.name,
        size: identity.size,
        variant: identity.variant,
        brandId: identity.brandId,
        model: identity.model,
        specification: clean(d.specification),
        categoryId,
        minStockMilli: d.minStock,
        colors: {
          deleteMany: removed.length ? { colorId: { in: removed.map((c) => c.id) } } : undefined,
          create: added.length ? added.map((colorId) => ({ colorId })) : undefined,
        },
        // Only someone allowed to see cost may change it; other edits leave it untouched.
        ...(can(user.access, "costs") && d.latestCostRs !== undefined
          ? { latestCostPaisa: rupeesToPaisa(d.latestCostRs) }
          : {}),
      },
    });

    await audit({ id: user.id, username: user.username }, "PRODUCT_EDIT", "Product", d.productId, `Edited product ${existing.code} — ${named.name}`);
    revalidatePath("/products");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

// --- Delete a product -----------------------------------------------------
// Hard-delete only if it has never been used; otherwise deactivate (hide) it so
// bills, purchases and profit history stay intact.
export async function deleteProduct(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("productDelete");
    const productId = String(formData.get("productId") ?? "");
    if (!productId) return { ok: false, error: "Missing product" };

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) return { ok: false, error: "Product not found" };

    const [movements, invoiceItems, purchaseItems] = await Promise.all([
      prisma.stockMovement.count({ where: { productId } }),
      prisma.invoiceItem.count({ where: { productId } }),
      prisma.purchaseItem.count({ where: { productId } }),
    ]);
    const used = movements + invoiceItems + purchaseItems > 0;

    if (used) {
      await prisma.product.update({ where: { id: productId }, data: { active: false } });
      await audit({ id: user.id, username: user.username }, "PRODUCT_HIDE", "Product", productId, `Hid product ${product.code} (has history)`);
      revalidatePath("/products");
      return { ok: true, message: `${product.name} had history, so it was hidden instead of deleted.` };
    }

    await prisma.product.delete({ where: { id: productId } });
    await audit({ id: user.id, username: user.username }, "PRODUCT_DELETE", "Product", productId, `Deleted product ${product.code} — ${product.name}`);
    revalidatePath("/products");
    return { ok: true, message: `${product.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}
