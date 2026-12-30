import { prisma } from "@/lib/prisma";

/** How to reach the website, or null before the owner has set it up. */
export const getConnection = async () => (await prisma.websiteConnection.findUnique({ where: { id: "default" } })) ?? null;
