-- Many bank and wallet accounts (client request 2026-12-18: "I have two
-- accounts in UBL, two in Bank Al Habib, then my JazzCash, Easypaisa ... I
-- should have an option showing which account this payment is transferred
-- to"), and expenses that say how they were paid. Additive only: every new
-- column is nullable or has a default, so existing rows keep meaning what they
-- meant (no account = the first Cash / Bank account, as before).
-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "paidFromAccountId" TEXT;

-- AlterTable
ALTER TABLE "InvoicePayment" ADD COLUMN     "accountId" TEXT;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "accountId" TEXT;

-- AlterTable
ALTER TABLE "Cheque" ADD COLUMN     "accountId" TEXT;

-- AlterTable
ALTER TABLE "MoneyAccount" ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "detail" TEXT;

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "chequeNo" TEXT,
ADD COLUMN     "paidTo" TEXT,
ADD COLUMN     "payMethod" TEXT,
ADD COLUMN     "personal" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_paidFromAccountId_fkey" FOREIGN KEY ("paidFromAccountId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Cheque" ADD CONSTRAINT "Cheque_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

