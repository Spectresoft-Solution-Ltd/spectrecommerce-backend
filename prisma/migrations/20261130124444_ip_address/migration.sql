/*
  Warnings:

  - A unique constraint covering the columns `[store_id,guest_id]` on the table `Cart` will be added. If there are existing duplicate values, this will fail.

*/
-- DropForeignKey
ALTER TABLE "Cart" DROP CONSTRAINT "Cart_user_id_fkey";

-- AlterTable
ALTER TABLE "Cart" ADD COLUMN     "guest_id" TEXT,
ADD COLUMN     "ip_address" TEXT,
ALTER COLUMN "user_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "Cart_guest_id_idx" ON "Cart"("guest_id");

-- CreateIndex
CREATE UNIQUE INDEX "Cart_store_id_guest_id_key" ON "Cart"("store_id", "guest_id");

-- AddForeignKey
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
