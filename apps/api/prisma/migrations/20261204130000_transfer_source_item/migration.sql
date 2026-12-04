-- Fase 10.3: item transfer menunjuk item pick list pesanan asal (foto bukti kondisi disimpan di item itu).
ALTER TABLE "event_transfer_items" ADD COLUMN "source_pick_item_id" UUID;
CREATE UNIQUE INDEX "event_transfer_items_source_pick_item_id_key" ON "event_transfer_items"("source_pick_item_id");
ALTER TABLE "event_transfer_items"
  ADD CONSTRAINT "event_transfer_items_source_pick_item_id_fkey"
  FOREIGN KEY ("source_pick_item_id") REFERENCES "pick_list_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Rollback: ALTER TABLE "event_transfer_items" DROP CONSTRAINT "event_transfer_items_source_pick_item_id_fkey", DROP COLUMN "source_pick_item_id";
