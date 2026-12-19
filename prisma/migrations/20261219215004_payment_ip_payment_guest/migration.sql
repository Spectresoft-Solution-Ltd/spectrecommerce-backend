/*
  Warnings:

  - You are about to drop the column `paymentId` on the `PaymentWebhookEvent` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "guest_id" TEXT,
ADD COLUMN     "ip_address" TEXT;

-- AlterTable
ALTER TABLE "PaymentWebhookEvent" DROP COLUMN "paymentId";
