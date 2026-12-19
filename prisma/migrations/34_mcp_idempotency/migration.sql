-- Idempotency table for MCP write tools (Phase 2A) so retries and double calls execute once.
CREATE TABLE "McpIdempotency" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "responseJson" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpIdempotency_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "McpIdempotency_userId_toolName_key_key" ON "McpIdempotency"("userId", "toolName", "key");
CREATE INDEX "McpIdempotency_createdAt_idx" ON "McpIdempotency"("createdAt");

ALTER TABLE "McpIdempotency" ADD CONSTRAINT "McpIdempotency_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
