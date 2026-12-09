/*
  Warnings:

  - A unique constraint covering the columns `[public_id]` on the table `Orders` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "Orders" ADD COLUMN     "guest_id" TEXT,
ADD COLUMN     "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
ADD COLUMN     "shipping_area" TEXT,
ADD COLUMN     "shipping_state" TEXT,
ADD COLUMN     "shipping_zone_name" TEXT,
ADD COLUMN     "storeShippingZoneId" INTEGER;

-- CreateTable
CREATE TABLE "StoreShippingZone" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreShippingZone_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreShippingArea" (
    "id" SERIAL NOT NULL,
    "shipping_zone_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "state" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreShippingArea_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreShippingRate" (
    "id" SERIAL NOT NULL,
    "shipping_zone_id" INTEGER NOT NULL,
    "currency" "Currency" NOT NULL,
    "delivery_fee" BIGINT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreShippingRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StoreShippingZone_store_id_state_is_active_idx" ON "StoreShippingZone"("store_id", "state", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingZone_store_id_state_name_key" ON "StoreShippingZone"("store_id", "state", "name");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingZone_id_store_id_state_key" ON "StoreShippingZone"("id", "store_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingZone_id_store_id_key" ON "StoreShippingZone"("id", "store_id");

-- CreateIndex
CREATE INDEX "StoreShippingArea_shipping_zone_id_store_id_state_idx" ON "StoreShippingArea"("shipping_zone_id", "store_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingArea_store_id_state_name_key" ON "StoreShippingArea"("store_id", "state", "name");

-- CreateIndex
CREATE INDEX "StoreShippingRate_currency_idx" ON "StoreShippingRate"("currency");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingRate_shipping_zone_id_currency_key" ON "StoreShippingRate"("shipping_zone_id", "currency");

-- CreateIndex
CREATE UNIQUE INDEX "Orders_public_id_key" ON "Orders"("public_id");

-- CreateIndex
CREATE INDEX "Orders_guest_id_idx" ON "Orders"("guest_id");

-- AddForeignKey
ALTER TABLE "Orders" ADD CONSTRAINT "Orders_storeShippingZoneId_store_id_fkey" FOREIGN KEY ("storeShippingZoneId", "store_id") REFERENCES "StoreShippingZone"("id", "store_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingZone" ADD CONSTRAINT "StoreShippingZone_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingArea" ADD CONSTRAINT "StoreShippingArea_shipping_zone_id_store_id_state_fkey" FOREIGN KEY ("shipping_zone_id", "store_id", "state") REFERENCES "StoreShippingZone"("id", "store_id", "state") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingRate" ADD CONSTRAINT "StoreShippingRate_shipping_zone_id_fkey" FOREIGN KEY ("shipping_zone_id") REFERENCES "StoreShippingZone"("id") ON DELETE CASCADE ON UPDATE CASCADE;
