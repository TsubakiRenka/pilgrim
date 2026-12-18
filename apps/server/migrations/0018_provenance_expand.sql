-- 0018：Provenance 双轴扩展（Expand 阶段，旧 provenance_type 保留并双写）
ALTER TABLE observations ADD COLUMN IF NOT EXISTS provenance_source text;
ALTER TABLE observations ADD COLUMN IF NOT EXISTS provenance_processing jsonb NOT NULL DEFAULT '[]';
ALTER TABLE observations ADD COLUMN IF NOT EXISTS epistemic_status text;

ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS provenance_source text;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS provenance_processing jsonb NOT NULL DEFAULT '[]';
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS epistemic_status text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'observations_provenance_source_check') THEN
    ALTER TABLE observations ADD CONSTRAINT observations_provenance_source_check
      CHECK (provenance_source IS NULL OR provenance_source IN
        ('user_input','external_web','external_file','device_telemetry','tool_result','system_generated','plugin'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'observations_epistemic_status_check') THEN
    ALTER TABLE observations ADD CONSTRAINT observations_epistemic_status_check
      CHECK (epistemic_status IS NULL OR epistemic_status IN ('asserted','observed','extracted','inferred'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_provenance_source_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_provenance_source_check
      CHECK (provenance_source IS NULL OR provenance_source IN
        ('user_input','external_web','external_file','device_telemetry','tool_result','system_generated','plugin'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_epistemic_status_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_epistemic_status_check
      CHECK (epistemic_status IS NULL OR epistemic_status IN ('asserted','observed','extracted','inferred'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS observations_provenance_source_idx ON observations (tenant_id, provenance_source);
CREATE INDEX IF NOT EXISTS observations_provenance_processing_gin ON observations USING gin (provenance_processing jsonb_path_ops);
CREATE INDEX IF NOT EXISTS observations_epistemic_idx ON observations (tenant_id, epistemic_status);
CREATE INDEX IF NOT EXISTS memory_provenance_source_idx ON memory_records (tenant_id, provenance_source);
CREATE INDEX IF NOT EXISTS memory_provenance_processing_gin ON memory_records USING gin (provenance_processing jsonb_path_ops);
CREATE INDEX IF NOT EXISTS memory_epistemic_idx ON memory_records (tenant_id, epistemic_status);

-- Dual-write 兼容层：新写入未显式给出新列时，按旧 provenance_type / modality 自动派生。
CREATE OR REPLACE FUNCTION v03_fill_provenance_axes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  src text;
  proc jsonb;
  epi text;
  modality_val text;
BEGIN
  modality_val := to_jsonb(NEW) ->> 'modality';
  IF NEW.provenance_source IS NULL OR NEW.epistemic_status IS NULL OR NEW.provenance_processing IS NULL
     OR jsonb_array_length(COALESCE(NEW.provenance_processing, '[]'::jsonb)) = 0 THEN
    CASE NEW.provenance_type
      WHEN 'user_assertion' THEN
        src := 'user_input'; proc := '["normalized"]'::jsonb; epi := 'asserted';
      WHEN 'direct_observation' THEN
        proc := '["normalized"]'::jsonb; epi := 'observed';
        IF modality_val = 'web' THEN src := 'external_web';
        ELSIF modality_val = 'device' THEN src := 'device_telemetry';
        ELSIF modality_val IN ('text','image','audio','video') THEN src := 'user_input';
        ELSE src := 'system_generated';
        END IF;
      WHEN 'external_source' THEN
        src := 'external_web'; proc := '["parsed"]'::jsonb; epi := 'extracted';
      WHEN 'tool_result' THEN
        src := 'tool_result'; proc := '["normalized"]'::jsonb; epi := 'observed';
      WHEN 'inference' THEN
        src := 'system_generated'; proc := '["inferred"]'::jsonb; epi := 'inferred';
      WHEN 'model_generated' THEN
        src := 'system_generated'; proc := '["inferred"]'::jsonb; epi := 'inferred';
      ELSE
        src := 'system_generated'; proc := '["normalized"]'::jsonb; epi := 'observed';
    END CASE;
    NEW.provenance_source := COALESCE(NEW.provenance_source, src);
    IF NEW.provenance_processing IS NULL OR jsonb_array_length(NEW.provenance_processing) = 0 THEN
      NEW.provenance_processing := proc;
    END IF;
    NEW.epistemic_status := COALESCE(NEW.epistemic_status, epi);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS observations_fill_provenance_axes ON observations;
CREATE TRIGGER observations_fill_provenance_axes
  BEFORE INSERT OR UPDATE OF provenance_type, provenance_source, provenance_processing, epistemic_status ON observations
  FOR EACH ROW EXECUTE FUNCTION v03_fill_provenance_axes();

DROP TRIGGER IF EXISTS memory_records_fill_provenance_axes ON memory_records;
CREATE TRIGGER memory_records_fill_provenance_axes
  BEFORE INSERT OR UPDATE OF provenance_type, provenance_source, provenance_processing, epistemic_status ON memory_records
  FOR EACH ROW EXECUTE FUNCTION v03_fill_provenance_axes();