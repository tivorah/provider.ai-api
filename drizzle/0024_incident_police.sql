-- When the police were told about an incident: their event or reference number, so it can be quoted later.
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS police_reference text CHECK (police_reference IS NULL OR char_length(police_reference) <= 60);
