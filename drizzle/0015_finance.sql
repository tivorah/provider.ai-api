-- Finance for a disability provider: rates, who each participant's invoices go to, which shifts have been
-- invoiced and approved for pay, staff pay rates, and how the organisation invoices and runs payroll.
CREATE TABLE finance_settings (
  organisation_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  invoice_prefix text NOT NULL DEFAULT 'INV-',
  next_invoice_number integer NOT NULL DEFAULT 1001,
  payment_terms_days integer NOT NULL DEFAULT 14 CHECK (payment_terms_days BETWEEN 0 AND 120),
  gst_registered boolean NOT NULL DEFAULT false,
  business_name text NOT NULL DEFAULT '',
  abn text NOT NULL DEFAULT '',
  payment_details text NOT NULL DEFAULT '',
  -- built_in: pay runs are prepared here. external: hours are exported to the named payroll system and pay runs here are off.
  payroll_mode text NOT NULL DEFAULT 'built_in' CHECK (payroll_mode IN ('built_in', 'external')),
  payroll_provider text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE support_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  code text NOT NULL DEFAULT '',
  name text NOT NULL,
  unit text NOT NULL DEFAULT 'hour' CHECK (unit IN ('hour', 'each', 'km')),
  rate numeric(10, 2) NOT NULL DEFAULT 0 CHECK (rate >= 0),
  gst_free boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX support_rates_org_idx ON support_rates (organisation_id, active, sort);--> statement-breakpoint
CREATE TABLE participant_billing (
  participant_id uuid PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  payer_type text NOT NULL DEFAULT 'plan_managed' CHECK (payer_type IN ('plan_managed', 'self_managed', 'ndia_managed')),
  payer_name text NOT NULL DEFAULT '',
  payer_email text NOT NULL DEFAULT '',
  default_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE shift_billing (
  shift_id uuid PRIMARY KEY REFERENCES shifts(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  timesheet_status text NOT NULL DEFAULT 'pending' CHECK (timesheet_status IN ('pending', 'approved')),
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  pay_period_id uuid REFERENCES pay_periods(id) ON DELETE SET NULL
);--> statement-breakpoint
CREATE INDEX shift_billing_invoice_idx ON shift_billing (invoice_id);--> statement-breakpoint
CREATE INDEX shift_billing_pay_idx ON shift_billing (organisation_id, timesheet_status, pay_period_id);--> statement-breakpoint
CREATE TABLE employee_pay (
  employee_id uuid PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  hourly_rate numeric(10, 2) NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0),
  classification text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
