/*
  Warnings:

  - A unique constraint covering the columns `[id,store_id]` on the table `Category` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "Category_id_store_id_key" ON "Category"("id", "store_id");
