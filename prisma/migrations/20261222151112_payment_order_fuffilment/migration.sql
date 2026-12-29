-- CreateEnum
CREATE TYPE "PaymentFulfillmentStatus" AS ENUM ('PENDING', 'COMPLETED', 'ON_HOLD');

-- AlterEnum
ALTER TYPE "OrderStatus" ADD VALUE 'ON_HOLD';

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "fulfillment_status" "PaymentFulfillmentStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "late_success_at" TIMESTAMP(3),
ADD COLUMN     "late_success_detected" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "late_success_provider_reference" TEXT,
ADD COLUMN     "needs_refund" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "refund_reason" TEXT;
