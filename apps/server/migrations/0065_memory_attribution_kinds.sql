-- R1 can persist user experiences and third-party reports. Keep all 0058
-- values and validate the expanded set atomically in the migration transaction.
ALTER TABLE memory_records
  DROP CONSTRAINT IF EXISTS memory_records_semantic_kind_check,
  ADD CONSTRAINT memory_records_semantic_kind_check
  CHECK (semantic_kind IN (
    'objective_fact', 'user_statement', 'behavior_observation', 'agent_inference',
    'user_preference', 'agent_preference', 'mutual_agreement', 'shared_experience',
    'agent_experience', 'user_experience', 'third_party_report', 'unknown'
  ));
