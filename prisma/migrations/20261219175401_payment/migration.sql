/*
  Warnings:

  - A unique constraint covering the columns `[store_id,U_key]` on the table `Payment` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[provider_config_id,provider_reference]` on the table `Payment` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "Status" ADD VALUE 'EXPIRED';
ALTER TYPE "Status" ADD VALUE 'REQUIRES_RECONCILATION';

-- DropIndex
DROP INDEX "Payment_provider_config_id_provider_reference_idx";

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "U_key" TEXT,
ADD COLUMN     "checkout_url" TEXT,
ADD COLUMN     "expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "PaymentWebhookEvent" ADD COLUMN     "paymentId" INTEGER,
ADD COLUMN     "payment_id" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "Payment_store_id_U_key_key" ON "Payment"("store_id", "U_key");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_provider_config_id_provider_reference_key" ON "Payment"("provider_config_id", "provider_reference");

-- AddForeignKey
ALTER TABLE "PaymentWebhookEvent" ADD CONSTRAINT "PaymentWebhookEvent_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
