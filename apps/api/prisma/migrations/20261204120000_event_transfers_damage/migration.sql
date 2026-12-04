-- Fase 10: transfer antar-event (serah langsung tanpa gudang) dan temuan kerusakan.
-- Aditif: hanya tabel/kolom/nilai enum baru; data lama tidak berubah.

ALTER TYPE "PickItemStatus" ADD VALUE 'TRANSFERRED';
ALTER TYPE "ScanAction" ADD VALUE 'TRANSFER_OUT';
ALTER TYPE "ScanAction" ADD VALUE 'TRANSFER_IN';
ALTER TYPE "InvoiceKind" ADD VALUE 'DAMAGE';

CREATE TYPE "TransferStatus" AS ENUM ('PLANNED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED');
CREATE TYPE "DamageKind" AS ENUM ('DAMAGED', 'MISSING');
CREATE TYPE "DamageDecision" AS ENUM ('PENDING', 'BILLED', 'WAIVED');

CREATE SEQUENCE "event_transfer_number_seq" START 1;

CREATE TABLE "event_transfers" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "number" TEXT NOT NULL,
  "from_order_id" UUID NOT NULL,
  "to_order_id" UUID NOT NULL,
  "status" "TransferStatus" NOT NULL DEFAULT 'PLANNED',
  "note" TEXT,
  "checked_at" TIMESTAMPTZ(3),
  "checked_by" UUID,
  "received_at" TIMESTAMPTZ(3),
  "received_by" UUID,
  "cancelled_at" TIMESTAMPTZ(3),
  "cancel_reason" TEXT,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "event_transfers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "event_transfers_distinct_orders_chk" CHECK ("from_order_id" <> "to_order_id")
);
CREATE UNIQUE INDEX "event_transfers_number_key" ON "event_transfers"("number");
CREATE INDEX "event_transfers_from_order_id_idx" ON "event_transfers"("from_order_id");
CREATE INDEX "event_transfers_to_order_id_idx" ON "event_transfers"("to_order_id");
CREATE INDEX "event_transfers_status_idx" ON "event_transfers"("status");
ALTER TABLE "event_transfers"
  ADD CONSTRAINT "event_transfers_from_order_id_fkey" FOREIGN KEY ("from_order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "event_transfers_to_order_id_fkey" FOREIGN KEY ("to_order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "event_transfer_lines" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "transfer_id" UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "quantity" INTEGER NOT NULL,
  CONSTRAINT "event_transfer_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "event_transfer_lines_quantity_chk" CHECK ("quantity" > 0)
);
CREATE UNIQUE INDEX "event_transfer_lines_transfer_id_product_id_key" ON "event_transfer_lines"("transfer_id", "product_id");
ALTER TABLE "event_transfer_lines"
  ADD CONSTRAINT "event_transfer_lines_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "event_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "event_transfer_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "event_transfer_items" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "transfer_id" UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "asset_id" UUID,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "condition_out" "AssetCondition",
  "condition_in" "AssetCondition",
  "damaged_from_origin" BOOLEAN NOT NULL DEFAULT false,
  "received_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "event_transfer_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "event_transfer_items_quantity_chk" CHECK ("quantity" > 0),
  -- Aset QR selalu satu unit.
  CONSTRAINT "event_transfer_items_asset_qty_chk" CHECK ("asset_id" IS NULL OR "quantity" = 1)
);
CREATE UNIQUE INDEX "event_transfer_items_transfer_id_asset_id_key" ON "event_transfer_items"("transfer_id", "asset_id");
CREATE INDEX "event_transfer_items_transfer_id_idx" ON "event_transfer_items"("transfer_id");
ALTER TABLE "event_transfer_items"
  ADD CONSTRAINT "event_transfer_items_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "event_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "event_transfer_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "event_transfer_items_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "pick_list_items"
  ADD COLUMN "transfer_item_id" UUID,
  ADD COLUMN "damaged_from_origin" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "pick_list_items_transfer_item_id_key" ON "pick_list_items"("transfer_item_id");
ALTER TABLE "pick_list_items"
  ADD CONSTRAINT "pick_list_items_transfer_item_id_fkey" FOREIGN KEY ("transfer_item_id") REFERENCES "event_transfer_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "damage_findings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "order_id" UUID NOT NULL,
  "pick_list_id" UUID,
  "asset_id" UUID,
  "product_id" UUID NOT NULL,
  "transfer_item_id" UUID,
  "kind" "DamageKind" NOT NULL,
  "condition" "AssetCondition",
  "note" TEXT,
  "status" "DamageDecision" NOT NULL DEFAULT 'PENDING',
  "amount" BIGINT,
  "decision_reason" TEXT,
  "decided_by" UUID,
  "decided_at" TIMESTAMPTZ(3),
  "invoice_id" UUID,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "damage_findings_pkey" PRIMARY KEY ("id"),
  -- Ditagih: nominal > 0 wajib; tidak ditagih: alasan wajib; menunggu: belum ada keputusan.
  CONSTRAINT "damage_findings_decision_chk" CHECK (
    ("status" = 'PENDING' AND "amount" IS NULL AND "invoice_id" IS NULL)
    OR ("status" = 'BILLED' AND "amount" IS NOT NULL AND "amount" > 0)
    OR ("status" = 'WAIVED' AND "decision_reason" IS NOT NULL AND "invoice_id" IS NULL)
  )
);
CREATE UNIQUE INDEX "damage_findings_invoice_id_key" ON "damage_findings"("invoice_id");
CREATE INDEX "damage_findings_order_id_status_idx" ON "damage_findings"("order_id", "status");
CREATE INDEX "damage_findings_asset_id_idx" ON "damage_findings"("asset_id");
ALTER TABLE "damage_findings"
  ADD CONSTRAINT "damage_findings_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "damage_findings_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "damage_findings_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "damage_findings_transfer_item_id_fkey" FOREIGN KEY ("transfer_item_id") REFERENCES "event_transfer_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "damage_findings_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rollback (nilai enum yang ditambahkan tidak dapat dihapus di PostgreSQL):
--   DROP TABLE "damage_findings"; ALTER TABLE "pick_list_items" DROP COLUMN "transfer_item_id", DROP COLUMN "damaged_from_origin";
--   DROP TABLE "event_transfer_items", "event_transfer_lines", "event_transfers"; DROP SEQUENCE "event_transfer_number_seq";
--   DROP TYPE "DamageDecision", "DamageKind", "TransferStatus";
