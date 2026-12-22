-- AlterTable
ALTER TABLE "StorePaymentProvider" ADD COLUMN     "webhook_endpoint_code" TEXT,
ADD COLUMN     "webhook_url" TEXT,
ADD COLUMN     "webhook_verified_at" TIMESTAMP(3);
