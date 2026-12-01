-- Pembatalan pesanan: sisa tagihan ditutup (dianggap lunas) dan pengembalian sebagian dicatat. Aditif.
ALTER TABLE "invoices" ADD COLUMN "settled_at" TIMESTAMPTZ(3);
ALTER TABLE "invoices" ADD COLUMN "settle_reason" TEXT;

CREATE TABLE "refunds" (
  "id" UUID NOT NULL,
  "invoice_id" UUID NOT NULL,
  "method" "PaymentMethod" NOT NULL,
  "amount" BIGINT NOT NULL,
  "reference" TEXT,
  "note" TEXT,
  "recorded_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "refunds_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "refunds_amount_positive" CHECK ("amount" > 0)
);
CREATE INDEX "refunds_invoice_id_idx" ON "refunds"("invoice_id");
CREATE INDEX "refunds_created_at_idx" ON "refunds"("created_at");
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "refunds_append_only" BEFORE UPDATE OR DELETE ON "refunds"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();

-- Data lama: invoice aktif milik pesanan no-show ditutup (sisa tagihan dianggap lunas).
UPDATE "invoices" AS i
  SET "settled_at" = o."no_show_at", "settle_reason" = 'Pesanan tidak diambil (no-show)'
  FROM "orders" AS o
  WHERE i."order_id" = o."id" AND i."status" = 'ISSUED'
    AND o."status" = 'CANCELLED' AND o."no_show_at" IS NOT NULL;

-- Rollback:
--   DROP TABLE "refunds";
--   ALTER TABLE "invoices" DROP COLUMN "settled_at", DROP COLUMN "settle_reason";
