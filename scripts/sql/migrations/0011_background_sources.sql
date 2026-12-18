-- 与已存背景各段同序，每段只记来源消息编号列表。旧库不回填，不另存原话。
ALTER TABLE checklist_item ADD COLUMN background_sources_json TEXT
  CHECK (background_sources_json IS NULL OR
    (json_valid(background_sources_json) AND json_type(background_sources_json) = 'array'));
