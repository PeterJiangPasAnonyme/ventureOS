-- BM25 keyword search. Neon only (Postgres 16+), so it is kept out of the normal migrations;
-- without it, search falls back to ts_rank. Apply once with: npm run db:bm25
-- Word statistics are taken when the index is built and refreshed by VACUUM, so run this after a bulk load.
CREATE EXTENSION IF NOT EXISTS lakebase_text;
CREATE INDEX IF NOT EXISTS chunks_bm25_idx ON chunks USING lakebase_bm25 (to_tsvector('english'::regconfig, content));
