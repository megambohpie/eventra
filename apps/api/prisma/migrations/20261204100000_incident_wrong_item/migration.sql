-- Laporan "barang salah bawa": jenis insiden + produk yang seharusnya dibawa.
CREATE TYPE "IncidentKind" AS ENUM ('DAMAGE', 'WRONG_ITEM');

ALTER TABLE "incidents"
  ADD COLUMN "kind" "IncidentKind" NOT NULL DEFAULT 'DAMAGE',
  ADD COLUMN "expected_product_id" UUID;

ALTER TABLE "incidents"
  ADD CONSTRAINT "incidents_expected_product_id_fkey"
  FOREIGN KEY ("expected_product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Produk yang seharusnya wajib ada tepat untuk WRONG_ITEM.
ALTER TABLE "incidents"
  ADD CONSTRAINT "incidents_kind_expected_product_chk"
  CHECK (("kind" = 'WRONG_ITEM') = ("expected_product_id" IS NOT NULL));
-- Rollback: ALTER TABLE "incidents" DROP CONSTRAINT "incidents_kind_expected_product_chk", DROP CONSTRAINT "incidents_expected_product_id_fkey", DROP COLUMN "expected_product_id", DROP COLUMN "kind"; DROP TYPE "IncidentKind";
