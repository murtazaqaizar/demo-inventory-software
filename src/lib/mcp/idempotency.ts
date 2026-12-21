import { prisma } from "@/lib/prisma";
import { sha256Hex } from "@/lib/mcp/oauth";
import { McpToolError } from "@/lib/mcp/helpers";

const STALE_LOCK_MS = 2 * 60 * 1000; // 2 minutes

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

export function hashWritePayload(payload: unknown): string {
  return sha256Hex(JSON.stringify(canonicalize(payload)));
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

function resolveExistingRecord<T extends Record<string, unknown>>(
  existing: { requestHash: string; status: string; responseJson: string | null; createdAt: Date; undoneAt: Date | null },
  requestHash: string
): (T & { idempotentReplay: true }) {
  if (existing.requestHash !== requestHash) {
    throw new McpToolError(
      "This idempotencyKey was already used with different arguments. Generate a new idempotencyKey."
    );
  }
  if (existing.undoneAt) {
    throw new McpToolError(
      "This action was already undone in AI Activity Monitor. Use a new idempotencyKey if you intentionally want to record it again."
    );
  }
  if (existing.status === "COMPLETED" && existing.responseJson) {
    const cached = JSON.parse(existing.responseJson) as T;
    return { ...cached, idempotentReplay: true };
  }
  const ageMs = Date.now() - existing.createdAt.getTime();
  if (ageMs > STALE_LOCK_MS) {
    throw new McpToolError(
      "An earlier attempt with this idempotencyKey timed out in an uncertain state. Check the ledger in the app before retrying with a new idempotencyKey."
    );
  }
  throw new McpToolError(
    "A request with this idempotencyKey is already in progress. Wait a moment and retry."
  );
}

/**
 * Pure read-only fast-path check BEFORE mutable state validations (like bill/purchase
 * owing checks). Ensures retrying an already-committed allocated payment returns
 * `idempotentReplay: true` instead of failing because the bill now owes Rs 0.
 */
export async function checkIdempotentReplay<T extends Record<string, unknown>>(opts: {
  userId: string;
  toolName: string;
  key: string;
  payload: unknown;
}): Promise<(T & { idempotentReplay: true }) | null> {
  const existing = await prisma.mcpIdempotency.findUnique({
    where: {
      userId_toolName_key: {
        userId: opts.userId,
        toolName: opts.toolName,
        key: opts.key,
      },
    },
  });
  if (!existing) return null;
  return resolveExistingRecord<T>(existing, hashWritePayload(opts.payload));
}

/**
 * Guarantees a committed MCP write executes AT MOST ONCE for a given
 * (userId, toolName, key), even under concurrent double calls.
 *
 * - Call `markCommitted()` immediately after the underlying Server Action returns `{ ok: true }`.
 * - Once `markCommitted()` is called, the IN_PROGRESS lock is NEVER deleted on post-commit errors,
 *   preventing a retry from performing a second financial write.
 */
export async function runIdempotentWrite<T extends Record<string, unknown>>(opts: {
  userId: string;
  toolName: string;
  key: string;
  payload: unknown;
  execute: (markCommitted: (entity?: { entityType: string; entityId: string }) => void) => Promise<T>;
}): Promise<T & { idempotentReplay: boolean }> {
  const requestHash = hashWritePayload(opts.payload);

  let recordId: string;
  try {
    const created = await prisma.mcpIdempotency.create({
      data: {
        userId: opts.userId,
        toolName: opts.toolName,
        key: opts.key,
        requestHash,
        status: "IN_PROGRESS",
      },
      select: { id: true },
    });
    recordId = created.id;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;

    const existing = await prisma.mcpIdempotency.findUnique({
      where: {
        userId_toolName_key: {
          userId: opts.userId,
          toolName: opts.toolName,
          key: opts.key,
        },
      },
    });
    if (!existing) {
      throw new McpToolError("Duplicate request could not be verified. Please retry with a new idempotencyKey.");
    }
    return resolveExistingRecord<T>(existing, requestHash);
  }

  let committed = false;
  let trackedEntity: { entityType: string; entityId: string } | undefined;
  const markCommitted = (entity?: { entityType: string; entityId: string }) => {
    committed = true;
    if (entity) trackedEntity = entity;
  };

  let result: T;
  try {
    result = await opts.execute(markCommitted);
  } catch (err) {
    // Only release the lock if the underlying Server Action NEVER committed!
    if (!committed) {
      await prisma.mcpIdempotency
        .deleteMany({ where: { id: recordId, status: "IN_PROGRESS" } })
        .catch(() => {});
    }
    throw err;
  }

  // Persist completion best-effort; never delete the lock if update transiently fails after commit.
  await prisma.mcpIdempotency
    .update({
      where: { id: recordId },
      data: {
        status: "COMPLETED",
        responseJson: JSON.stringify(result),
        entityType: trackedEntity?.entityType ?? null,
        entityId: trackedEntity?.entityId ?? null,
      },
    })
    .catch(() => {});

  return { ...result, idempotentReplay: false };
}
