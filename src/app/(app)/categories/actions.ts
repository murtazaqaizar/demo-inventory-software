"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { requireOwnerApi, requirePermApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { PIECE_UNIT_ID } from "@/lib/qty";
import { sameText } from "@/lib/same-text";
import { SHOP_LOCATION_ID } from "@/lib/locations";

export type ActionResult = { ok: boolean; error?: string; message?: string };

const tidy = (s: string) => s.trim().replace(/\s+/g, " ");
const nameField = z
  .string()
  .transform(tidy)
  .pipe(z.string().min(1, "Name is required").max(40, "Keep the name under 40 characters"));
const unitIdField = z.string().min(1, "Pick a unit");

function done() {
  revalidatePath("/categories");
  revalidatePath("/products");
}

async function unitName(unitId: string) {
  return (await prisma.unit.findUnique({ where: { id: unitId }, select: { name: true } }))?.name;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

// Same name ignoring case counts as a duplicate, so "wire" can't sit next to "Wire".
async function categoryNameTaken(name: string, exceptId?: string) {
  const hit = await prisma.category.findFirst({
    where: { name: sameText(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  return !!hit;
}

// Staff may add categories (they add products too); renaming, changing the unit
// and deleting are owner-only because they change how existing stock reads.
export async function createCategory(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("categories");
    const parsed = z.object({ name: nameField, unitId: unitIdField }).safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { name, unitId } = parsed.data;
    if (await categoryNameTaken(name)) return { ok: false, error: `A category called "${name}" already exists.` };
    const uName = await unitName(unitId);
    if (!uName) return { ok: false, error: "That unit no longer exists. Refresh the page." };

    const c = await prisma.category.create({ data: { name, unitId } });
    await audit({ id: user.id, username: user.username }, "CATEGORY_ADD", "Category", c.id, `Added category ${name} (${uName})`);
    done();
    return { ok: true, message: `${name} added.` };
  }, (error) => ({ ok: false, error }));
}

export async function updateCategory(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = z
      .object({ categoryId: z.string().min(1), name: nameField, unitId: unitIdField })
      .safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { categoryId, name, unitId } = parsed.data;

    const existing = await prisma.category.findUnique({ where: { id: categoryId }, include: { unit: true } });
    if (!existing) return { ok: false, error: "Category not found" };
    if (await categoryNameTaken(name, categoryId)) return { ok: false, error: `A category called "${name}" already exists.` };
    const uName = await unitName(unitId);
    if (!uName) return { ok: false, error: "That unit no longer exists. Refresh the page." };

    if (unitId !== existing.unitId) {
      // Stored quantities are in the category's unit. Once stock has moved, changing
      // the unit would turn "200 pieces" into "200 meters" without anyone noticing.
      const history = await prisma.stockMovement.count({ where: { product: { categoryId } } });
      if (history > 0) {
        return {
          ok: false,
          error: `The unit of ${existing.name} is locked: its products already have stock entries in ${existing.unit.name} (${existing.unit.short}). Create a new category with the other unit instead.`,
        };
      }
    }

    // Products carry their category's name (they have no name of their own).
    await prisma.$transaction([
      prisma.category.update({ where: { id: categoryId }, data: { name, unitId } }),
      prisma.product.updateMany({ where: { categoryId }, data: { name } }),
    ]);
    await audit(
      { id: user.id, username: user.username },
      "CATEGORY_EDIT",
      "Category",
      categoryId,
      `Edited category ${existing.name} → ${name} (${uName})`
    );
    done();
    return { ok: true, message: "Saved." };
  }, (error) => ({ ok: false, error }));
}

export async function deleteCategory(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const categoryId = String(formData.get("categoryId") ?? "");
    const existing = await prisma.category.findUnique({
      where: { id: categoryId },
      include: { _count: { select: { products: true } } },
    });
    if (!existing) return { ok: false, error: "Category not found" };
    if (existing._count.products > 0) {
      return {
        ok: false,
        error: `${existing.name} still has ${existing._count.products} product(s). Move them to another category first.`,
      };
    }
    await prisma.category.delete({ where: { id: categoryId } });
    await audit({ id: user.id, username: user.username }, "CATEGORY_DELETE", "Category", categoryId, `Deleted category ${existing.name}`);
    done();
    return { ok: true, message: `${existing.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Units (client B: "the shop decides its own units")
// ---------------------------------------------------------------------------

const unitSchema = z.object({
  name: nameField,
  short: z
    .string()
    .transform(tidy)
    .pipe(z.string().min(1, "Short label is required, e.g. kg").max(8, "Keep the short label to 8 characters")),
  // Checkbox: present = on.
  decimals: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
});

async function unitClash(name: string, short: string, exceptId?: string): Promise<string | null> {
  const not = exceptId ? { id: { not: exceptId } } : {};
  const [byName, byShort] = await Promise.all([
    prisma.unit.findFirst({ where: { name: sameText(name), ...not }, select: { id: true } }),
    prisma.unit.findFirst({ where: { short: sameText(short), ...not }, select: { id: true } }),
  ]);
  if (byName) return `A unit called "${name}" already exists.`;
  if (byShort) return `The short label "${short}" is already used by another unit.`;
  return null;
}

export async function createUnit(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = unitSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { name, short, decimals } = parsed.data;
    const clash = await unitClash(name, short);
    if (clash) return { ok: false, error: clash };

    const u = await prisma.unit.create({ data: { name, short, decimals } });
    await audit({ id: user.id, username: user.username }, "UNIT_ADD", "Unit", u.id, `Added unit ${name} (${short})`);
    done();
    return { ok: true, message: `${name} added.` };
  }, (error) => ({ ok: false, error }));
}

export async function updateUnit(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = unitSchema.extend({ unitId: z.string().min(1) }).safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { unitId, name, short, decimals } = parsed.data;

    const existing = await prisma.unit.findUnique({ where: { id: unitId } });
    if (!existing) return { ok: false, error: "Unit not found" };
    const clash = await unitClash(name, short, unitId);
    if (clash) return { ok: false, error: clash };

    // Switching decimals OFF after stock exists could leave 2.5 of something that
    // may only be counted whole. Turning it ON is always safe.
    if (existing.decimals && !decimals) {
      const history = await prisma.stockMovement.count({ where: { product: { category: { unitId } } } });
      if (history > 0) {
        return { ok: false, error: `${existing.name} already has stock entries, so decimals can't be switched off.` };
      }
    }

    await prisma.unit.update({ where: { id: unitId }, data: { name, short, decimals } });
    await audit(
      { id: user.id, username: user.username },
      "UNIT_EDIT",
      "Unit",
      unitId,
      `Edited unit ${existing.name} (${existing.short}) → ${name} (${short})${decimals ? ", decimals allowed" : ""}`
    );
    done();
    return { ok: true, message: "Saved." };
  }, (error) => ({ ok: false, error }));
}

export async function deleteUnit(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const unitId = String(formData.get("unitId") ?? "");
    if (unitId === PIECE_UNIT_ID) {
      return { ok: false, error: "Piece can't be deleted — products without a category are counted in it." };
    }
    const existing = await prisma.unit.findUnique({
      where: { id: unitId },
      include: { _count: { select: { categories: true } } },
    });
    if (!existing) return { ok: false, error: "Unit not found" };
    if (existing._count.categories > 0) {
      return { ok: false, error: `${existing.name} is used by ${existing._count.categories} categor${existing._count.categories === 1 ? "y" : "ies"}.` };
    }
    await prisma.unit.delete({ where: { id: unitId } });
    await audit({ id: user.id, username: user.username }, "UNIT_DELETE", "Unit", unitId, `Deleted unit ${existing.name}`);
    done();
    return { ok: true, message: `${existing.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Colors (client B: "pick the color from a list, with the color shown")
// ---------------------------------------------------------------------------

const colorSchema = z.object({
  name: nameField,
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Pick a swatch color").transform((h) => h.toLowerCase()),
});

async function colorNameTaken(name: string, exceptId?: string) {
  const hit = await prisma.color.findFirst({
    where: { name: sameText(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  return !!hit;
}

// Staff may add colors (they add products too); edit and delete are owner-only.
export async function createColor(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("categories");
    const parsed = colorSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { name, hex } = parsed.data;
    if (await colorNameTaken(name)) return { ok: false, error: `A color called "${name}" already exists.` };

    const c = await prisma.color.create({ data: { name, hex } });
    await audit({ id: user.id, username: user.username }, "COLOR_ADD", "Color", c.id, `Added color ${name} (${hex})`);
    done();
    return { ok: true, message: `${name} added.` };
  }, (error) => ({ ok: false, error }));
}

export async function updateColor(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = colorSchema.extend({ colorId: z.string().min(1) }).safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { colorId, name, hex } = parsed.data;
    const existing = await prisma.color.findUnique({ where: { id: colorId } });
    if (!existing) return { ok: false, error: "Color not found" };
    if (await colorNameTaken(name, colorId)) return { ok: false, error: `A color called "${name}" already exists.` };

    await prisma.color.update({ where: { id: colorId }, data: { name, hex } });
    await audit({ id: user.id, username: user.username }, "COLOR_EDIT", "Color", colorId, `Edited color ${existing.name} → ${name} (${hex})`);
    done();
    return { ok: true, message: "Saved." };
  }, (error) => ({ ok: false, error }));
}

export async function deleteColor(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const colorId = String(formData.get("colorId") ?? "");
    const existing = await prisma.color.findUnique({
      where: { id: colorId },
      include: {
        _count: {
          select: {
            variants: true, movements: true, invoiceItems: true, purchaseItems: true,
            creditNoteItems: true, quotationItems: true, poItems: true,
          },
        },
      },
    });
    if (!existing) return { ok: false, error: "Color not found" };
    if (existing._count.variants > 0) {
      return { ok: false, error: `${existing.name} is used by ${existing._count.variants} product(s).` };
    }
    // Stock history keeps the color it moved in; deleting would blank it out.
    if (existing._count.movements > 0) {
      return { ok: false, error: `${existing.name} has stock history, so it can't be deleted.` };
    }
    // So do the papers it was written on.
    const { invoiceItems, purchaseItems, creditNoteItems, quotationItems, poItems } = existing._count;
    if (invoiceItems + purchaseItems + creditNoteItems + quotationItems + poItems > 0) {
      return { ok: false, error: `${existing.name} is on a saved bill, quotation, purchase, order or return, so it can't be deleted.` };
    }
    await prisma.color.delete({ where: { id: colorId } });
    await audit({ id: user.id, username: user.username }, "COLOR_DELETE", "Color", colorId, `Deleted color ${existing.name}`);
    done();
    return { ok: true, message: `${existing.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Locations (client C, 2026-11-30: stock in the shop AND in the warehouse)
// Owner only — unlike brands, a location changes where stock lives.
// ---------------------------------------------------------------------------

const locationSchema = z.object({ name: nameField });

async function locationNameTaken(name: string, exceptId?: string) {
  const hit = await prisma.location.findFirst({
    where: { name: sameText(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  return !!hit;
}

export async function createLocation(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = locationSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { name } = parsed.data;
    if (await locationNameTaken(name)) return { ok: false, error: `A location called "${name}" already exists.` };

    const l = await prisma.location.create({ data: { name } });
    await audit({ id: user.id, username: user.username }, "LOCATION_ADD", "Location", l.id, `Added location ${name}`);
    done();
    revalidatePath("/transfers");
    return { ok: true, message: `${name} added.` };
  }, (error) => ({ ok: false, error }));
}

// Renaming is safe — everything points at the location by id — including Shop.
export async function updateLocation(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = locationSchema.extend({ locationId: z.string().min(1) }).safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { locationId, name } = parsed.data;
    const existing = await prisma.location.findUnique({ where: { id: locationId } });
    if (!existing) return { ok: false, error: "Location not found" };
    if (await locationNameTaken(name, locationId)) return { ok: false, error: `A location called "${name}" already exists.` };

    await prisma.location.update({ where: { id: locationId }, data: { name } });
    await audit({ id: user.id, username: user.username }, "LOCATION_EDIT", "Location", locationId, `Renamed location ${existing.name} → ${name}`);
    done();
    revalidatePath("/transfers");
    return { ok: true, message: "Saved." };
  }, (error) => ({ ok: false, error }));
}

export async function deleteLocation(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const locationId = String(formData.get("locationId") ?? "");
    // Shop holds everything from before locations existed, and new lines default to it.
    if (locationId === SHOP_LOCATION_ID) return { ok: false, error: "Shop can't be deleted — rename it instead." };
    const existing = await prisma.location.findUnique({
      where: { id: locationId },
      include: {
        _count: { select: { movements: true, invoiceItems: true, purchaseItems: true, creditNoteItems: true, transfersOut: true, transfersIn: true } },
      },
    });
    if (!existing) return { ok: false, error: "Location not found" };
    // The database refuses too (ON DELETE RESTRICT); checking first gives a readable message.
    if (Object.values(existing._count).some((n) => n > 0)) {
      return { ok: false, error: `${existing.name} has stock history, so it can't be deleted.` };
    }
    await prisma.location.delete({ where: { id: locationId } });
    await audit({ id: user.id, username: user.username }, "LOCATION_DELETE", "Location", locationId, `Deleted location ${existing.name}`);
    done();
    revalidatePath("/transfers");
    return { ok: true, message: `${existing.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Brands (client C, 2026-11-30: products carry brand + model + specification)
// ---------------------------------------------------------------------------

const brandSchema = z.object({ name: nameField });

async function brandNameTaken(name: string, exceptId?: string) {
  const hit = await prisma.brand.findFirst({
    where: { name: sameText(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  return !!hit;
}

// Staff may add brands (they add products too); rename and delete are owner-only.
export async function createBrand(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("categories");
    const parsed = brandSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { name } = parsed.data;
    if (await brandNameTaken(name)) return { ok: false, error: `A brand called "${name}" already exists.` };

    const b = await prisma.brand.create({ data: { name } });
    await audit({ id: user.id, username: user.username }, "BRAND_ADD", "Brand", b.id, `Added brand ${name}`);
    done();
    return { ok: true, message: `${name} added.` };
  }, (error) => ({ ok: false, error }));
}

// Renaming is safe: products point at the brand by id, so every product, bill
// and quotation shows the new name at once.
export async function updateBrand(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = brandSchema.extend({ brandId: z.string().min(1) }).safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const { brandId, name } = parsed.data;
    const existing = await prisma.brand.findUnique({ where: { id: brandId } });
    if (!existing) return { ok: false, error: "Brand not found" };
    if (await brandNameTaken(name, brandId)) return { ok: false, error: `A brand called "${name}" already exists.` };

    await prisma.brand.update({ where: { id: brandId }, data: { name } });
    await audit({ id: user.id, username: user.username }, "BRAND_EDIT", "Brand", brandId, `Renamed brand ${existing.name} → ${name}`);
    done();
    return { ok: true, message: "Saved." };
  }, (error) => ({ ok: false, error }));
}

export async function deleteBrand(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const brandId = String(formData.get("brandId") ?? "");
    const existing = await prisma.brand.findUnique({
      where: { id: brandId },
      include: { _count: { select: { products: true } } },
    });
    if (!existing) return { ok: false, error: "Brand not found" };
    // The database refuses this too (ON DELETE RESTRICT); checking first gives a
    // readable message instead of a foreign-key error.
    if (existing._count.products > 0) {
      return { ok: false, error: `${existing.name} is used by ${existing._count.products} product(s).` };
    }
    await prisma.brand.delete({ where: { id: brandId } });
    await audit({ id: user.id, username: user.username }, "BRAND_DELETE", "Brand", brandId, `Deleted brand ${existing.name}`);
    done();
    return { ok: true, message: `${existing.name} deleted.` };
  }, (error) => ({ ok: false, error }));
}
