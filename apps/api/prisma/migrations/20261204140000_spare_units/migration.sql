-- Barang cadangan: unit tambahan tanpa harga yang ikut mengunci stok dan dikirim ke lokasi.
ALTER TABLE "order_items" ADD COLUMN "spare_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_spare_qty_check" CHECK ("spare_qty" >= 0);
ALTER TABLE "pick_list_lines" ADD COLUMN "spare_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "pick_list_lines" ADD CONSTRAINT "pick_list_lines_spare_qty_check" CHECK ("spare_qty" >= 0 AND "spare_qty" <= "quantity");
ALTER TYPE "IncidentDecision" ADD VALUE 'USE_SPARE';
