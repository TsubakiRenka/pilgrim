-- Old inline assets remain readable. New large resources are streamed in bounded chunks.
ALTER TABLE character_pack_assets ALTER COLUMN size_bytes TYPE bigint;
CREATE TABLE IF NOT EXISTS character_asset_chunks (
  pack_id uuid NOT NULL,
  path text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  content bytea NOT NULL,
  PRIMARY KEY (pack_id, path, ordinal),
  FOREIGN KEY (pack_id, path) REFERENCES character_pack_assets(pack_id, path) ON DELETE CASCADE
);
