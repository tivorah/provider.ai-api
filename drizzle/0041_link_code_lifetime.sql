-- A link code can last 7, 30 or 90 days, a year, or until it is used or cancelled. A code with no end date has no
-- expires_at. Shift app codes keep their 7 days.
ALTER TABLE worker_access_codes ALTER COLUMN expires_at DROP NOT NULL;--> statement-breakpoint
ALTER TABLE worker_access_codes DROP CONSTRAINT IF EXISTS worker_access_codes_expiry_check;--> statement-breakpoint
ALTER TABLE worker_access_codes ADD CONSTRAINT worker_access_codes_expiry_check CHECK (expires_at IS NOT NULL OR kind = 'member');
