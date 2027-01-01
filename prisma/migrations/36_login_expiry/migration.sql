-- Demo logins that stop by themselves. NULL (every existing login) = never ends.
ALTER TABLE "User" ADD COLUMN "expiresAt" TIMESTAMP(3);
