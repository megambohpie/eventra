-- Batal setelah barang keluar: stok baru dilepas setelah semua barang kembali. Aditif.
ALTER TABLE "orders" ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(3);

-- Rollback: ALTER TABLE "orders" DROP COLUMN "cancel_requested_at";
