/**
 * "Same text, ignoring capitals" for a Prisma where: `where: { name: sameText(name) }`.
 *
 * Prisma turns a case-insensitive `equals` into ILIKE, where % and _ stand for
 * any text and \ hides the next letter. Unescaped, the size "50%" counts as the
 * same as "50mm". Always use this to look for a duplicate name.
 */
export const sameText = (text: string) => ({
  equals: text.replace(/[\\%_]/g, "\\$&"),
  mode: "insensitive" as const,
});
