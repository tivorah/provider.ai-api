-- Travel and expenses a worker claims for a shift: kilometres driven with the participant, kilometres and time
-- travelling between shifts (when the business claims it), and out-of-pocket expenses with a receipt.
-- Each claim is approved or rejected on its own, billed to the participant at most once (invoice_id) and
-- reimbursed to the worker at most once (pay_period_id).
CREATE TABLE IF NOT EXISTS shift_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  -- participant_km: driving with the participant (activity-based transport). travel_km / travel_time: getting to this
  -- shift from the one before. expense: money the worker paid.
  kind text NOT NULL CHECK (kind IN ('participant_km', 'travel_km', 'travel_time', 'expense')),
  -- Kilometres for the two km kinds, minutes for travel_time, 1 for an expense.
  quantity numeric(8, 2) NOT NULL DEFAULT 0 CHECK (quantity >= 0 AND quantity <= 2000),
  -- What the worker paid, for an expense. Zero for the others.
  amount numeric(10, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0 AND amount <= 5000),
  category text CHECK (category IS NULL OR category IN ('parking', 'tolls', 'activity', 'meal', 'public_transport', 'other')),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  billable boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 300),
  auto_approved boolean NOT NULL DEFAULT false,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  pay_period_id uuid REFERENCES pay_periods(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'expense') = (category IS NOT NULL)),
  CHECK (status <> 'rejected' OR reason IS NOT NULL)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_claims_shift_idx ON shift_claims (shift_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_claims_org_status_idx ON shift_claims (organisation_id, status);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_claims_invoice_idx ON shift_claims (invoice_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_claims_pay_idx ON shift_claims (organisation_id, pay_period_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shift_claim_receipts (
  claim_id uuid PRIMARY KEY REFERENCES shift_claims(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  file_name text NOT NULL CHECK (char_length(file_name) <= 120),
  content_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  content bytea NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
-- How the business handles travel and expenses.
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS km_reimbursement_rate numeric(6, 2) CHECK (km_reimbursement_rate IS NULL OR (km_reimbursement_rate >= 0 AND km_reimbursement_rate <= 5));--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS claim_between_travel boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS participant_km_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS travel_km_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS travel_time_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS expense_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS expense_categories jsonb NOT NULL DEFAULT '{"parking":{"on":true,"bill":false},"tolls":{"on":true,"bill":false},"activity":{"on":true,"bill":true},"meal":{"on":true,"bill":false},"public_transport":{"on":true,"bill":false},"other":{"on":true,"bill":false}}'::jsonb;--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS receipt_required_over numeric(8, 2) NOT NULL DEFAULT 10 CHECK (receipt_required_over >= 0);--> statement-breakpoint
ALTER TABLE finance_settings ADD COLUMN IF NOT EXISTS claim_auto_approve_limit numeric(8, 2) NOT NULL DEFAULT 0 CHECK (claim_auto_approve_limit >= 0);
