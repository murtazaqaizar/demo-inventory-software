-- Track exact created entity and undo status for AI/MCP write actions.
ALTER TABLE "McpIdempotency"
  ADD COLUMN "entityType" TEXT,
  ADD COLUMN "entityId" TEXT,
  ADD COLUMN "undoneAt" TIMESTAMP(3),
  ADD COLUMN "undoneBy" TEXT,
  ADD COLUMN "undoNote" TEXT;

CREATE INDEX "McpIdempotency_entityType_entityId_idx" ON "McpIdempotency"("entityType", "entityId");
