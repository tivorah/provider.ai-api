CREATE TABLE IF NOT EXISTS "pay_periods" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "period_start" date NOT NULL,
  "period_end" date NOT NULL,
  "payment_date" date NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "external_pay_run_id" text,
  "approved_by" uuid REFERENCES "users"("id"),
  "approved_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pay_periods_org_dates_unique" ON "pay_periods" ("organisation_id", "period_start", "period_end");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "payroll_lines" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "pay_period_id" uuid NOT NULL REFERENCES "pay_periods"("id") ON DELETE cascade,
  "employee_id" uuid NOT NULL REFERENCES "employees"("id") ON DELETE restrict,
  "classification" text NOT NULL,
  "ordinary_hours" numeric(8,2) DEFAULT 0 NOT NULL,
  "overtime_hours" numeric(8,2) DEFAULT 0 NOT NULL,
  "penalty_hours" numeric(8,2) DEFAULT 0 NOT NULL,
  "allowances" numeric(12,2) DEFAULT 0 NOT NULL,
  "reimbursements" numeric(12,2) DEFAULT 0 NOT NULL,
  "gross_pay" numeric(12,2) DEFAULT 0 NOT NULL,
  "tax" numeric(12,2) DEFAULT 0 NOT NULL,
  "superannuation" numeric(12,2) DEFAULT 0 NOT NULL,
  "deductions" numeric(12,2) DEFAULT 0 NOT NULL,
  "net_pay" numeric(12,2) DEFAULT 0 NOT NULL,
  "leave_hours" numeric(8,2) DEFAULT 0 NOT NULL,
  "status" text DEFAULT 'review' NOT NULL,
  "external_payslip_id" text,
  "source" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payroll_lines_period_employee_unique" ON "payroll_lines" ("pay_period_id", "employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payroll_lines_org_period_idx" ON "payroll_lines" ("organisation_id", "pay_period_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invoices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "reference" text NOT NULL,
  "participant_id" uuid REFERENCES "participants"("id") ON DELETE restrict,
  "payer_name" text NOT NULL,
  "payer_type" text NOT NULL,
  "service_period_start" date NOT NULL,
  "service_period_end" date NOT NULL,
  "subtotal" numeric(12,2) NOT NULL,
  "tax" numeric(12,2) DEFAULT 0 NOT NULL,
  "total" numeric(12,2) NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "external_invoice_id" text,
  "due_date" date,
  "paid_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_org_reference_unique" ON "invoices" ("organisation_id", "reference");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invoice_lines" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "invoice_id" uuid NOT NULL REFERENCES "invoices"("id") ON DELETE cascade,
  "support_item_number" text NOT NULL,
  "description" text NOT NULL,
  "service_date" date NOT NULL,
  "quantity" numeric(10,2) NOT NULL,
  "unit_amount" numeric(12,2) NOT NULL,
  "line_total" numeric(12,2) NOT NULL,
  "evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_invoice_idx" ON "invoice_lines" ("invoice_id");
