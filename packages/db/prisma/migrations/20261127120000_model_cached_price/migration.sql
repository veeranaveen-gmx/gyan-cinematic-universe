-- Price for cached input tokens (prompt caching). NULL means "bill cached input at the normal input price".
ALTER TABLE "models" ADD COLUMN "price_cached_in_per_mtok" DECIMAL(12,6);
