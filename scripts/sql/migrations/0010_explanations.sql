ALTER TABLE message ADD COLUMN lab_ask_json TEXT;
ALTER TABLE message ADD COLUMN explanation_json TEXT;

CREATE TABLE comparison_confirmation (
  user_id TEXT NOT NULL REFERENCES visitor(user_id) ON DELETE CASCADE,
  source_version_id TEXT NOT NULL REFERENCES judgment_version(version_id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('version', 'matter')),
  target_id TEXT NOT NULL,
  diff_id TEXT NOT NULL,
  diff_digest TEXT NOT NULL,
  confirmed_type TEXT NOT NULL CHECK (confirmed_type IN ('fact_changed', 'condition_changed', 'preference_changed', 'misunderstood')),
  PRIMARY KEY (user_id, source_version_id, target_kind, target_id, diff_id)
) STRICT;

CREATE TRIGGER delete_target_version_confirmations AFTER DELETE ON judgment_version
BEGIN
  DELETE FROM comparison_confirmation WHERE user_id=OLD.user_id AND target_kind='version' AND target_id=OLD.version_id;
END;

CREATE TRIGGER delete_target_matter_confirmations AFTER DELETE ON matter
BEGIN
  DELETE FROM comparison_confirmation WHERE user_id=OLD.user_id AND target_kind='matter' AND target_id=OLD.matter_id;
END;
