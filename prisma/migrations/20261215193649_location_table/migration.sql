/*
  Warnings:

  - A unique constraint covering the columns `[shipping_zone_id,name]` on the table `StoreShippingArea` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[store_id,country_code,name]` on the table `StoreShippingZone` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `country_code` to the `StoreShippingZone` table without a default value. This is not possible if the table is not empty.

*/
-- DropForeignKey
ALTER TABLE "StoreShippingArea" DROP CONSTRAINT "StoreShippingArea_shipping_zone_id_store_id_state_fkey";

-- DropIndex
DROP INDEX "StoreShippingArea_shipping_zone_id_store_id_state_idx";

-- DropIndex
DROP INDEX "StoreShippingArea_store_id_state_name_key";

-- DropIndex
DROP INDEX "StoreShippingZone_id_store_id_state_key";

-- DropIndex
DROP INDEX "StoreShippingZone_store_id_state_is_active_idx";

-- DropIndex
DROP INDEX "StoreShippingZone_store_id_state_name_key";

-- AlterTable
ALTER TABLE "Orders" ADD COLUMN     "shipping_city" TEXT,
ADD COLUMN     "shipping_country" TEXT;

-- AlterTable
ALTER TABLE "StoreShippingArea" ADD COLUMN     "location_id" TEXT,
ALTER COLUMN "state" DROP NOT NULL;

-- AlterTable
ALTER TABLE "StoreShippingZone" ADD COLUMN     "country_code" VARCHAR(2) NOT NULL,
ADD COLUMN     "region_id" TEXT,
ALTER COLUMN "state" DROP NOT NULL;

-- CreateTable
CREATE TABLE "Country" (
    "code" VARCHAR(2) NOT NULL,
    "iso3" VARCHAR(3),
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Country_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "LocationNode" (
    "id" TEXT NOT NULL,
    "country_code" VARCHAR(2) NOT NULL,
    "parent_id" TEXT,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "type" TEXT NOT NULL,
    "external_id" TEXT,
    "source" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LocationNode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Country_iso3_key" ON "Country"("iso3");

-- CreateIndex
CREATE INDEX "LocationNode_country_code_parent_id_idx" ON "LocationNode"("country_code", "parent_id");

-- CreateIndex
CREATE INDEX "LocationNode_parent_id_idx" ON "LocationNode"("parent_id");

-- CreateIndex
CREATE UNIQUE INDEX "LocationNode_country_code_source_external_id_key" ON "LocationNode"("country_code", "source", "external_id");

-- CreateIndex
CREATE INDEX "StoreShippingArea_shipping_zone_id_store_id_idx" ON "StoreShippingArea"("shipping_zone_id", "store_id");

-- CreateIndex
CREATE INDEX "StoreShippingArea_location_id_idx" ON "StoreShippingArea"("location_id");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingArea_shipping_zone_id_name_key" ON "StoreShippingArea"("shipping_zone_id", "name");

-- CreateIndex
CREATE INDEX "StoreShippingZone_store_id_country_code_is_active_idx" ON "StoreShippingZone"("store_id", "country_code", "is_active");

-- CreateIndex
CREATE INDEX "StoreShippingZone_region_id_idx" ON "StoreShippingZone"("region_id");

-- CreateIndex
CREATE UNIQUE INDEX "StoreShippingZone_store_id_country_code_name_key" ON "StoreShippingZone"("store_id", "country_code", "name");

-- AddForeignKey
ALTER TABLE "LocationNode" ADD CONSTRAINT "LocationNode_country_code_fkey" FOREIGN KEY ("country_code") REFERENCES "Country"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LocationNode" ADD CONSTRAINT "LocationNode_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "LocationNode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingZone" ADD CONSTRAINT "StoreShippingZone_country_code_fkey" FOREIGN KEY ("country_code") REFERENCES "Country"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingZone" ADD CONSTRAINT "StoreShippingZone_region_id_fkey" FOREIGN KEY ("region_id") REFERENCES "LocationNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingArea" ADD CONSTRAINT "StoreShippingArea_shipping_zone_id_store_id_fkey" FOREIGN KEY ("shipping_zone_id", "store_id") REFERENCES "StoreShippingZone"("id", "store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreShippingArea" ADD CONSTRAINT "StoreShippingArea_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "LocationNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;
