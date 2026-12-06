-- Shift offers: a coordinator offers an unassigned shift to a worker, who accepts or declines.
-- Accepting assigns the shift to that worker and withdraws any other offers for the same shift.
CREATE TYPE shift_offer_status AS ENUM ('pending', 'accepted', 'declined', 'withdrawn', 'expired');--> statement-breakpoint
CREATE TABLE shift_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  status shift_offer_status NOT NULL DEFAULT 'pending',
  message text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  expires_at timestamptz NOT NULL
);--> statement-breakpoint
-- One live offer per worker per shift.
CREATE UNIQUE INDEX shift_offers_one_pending ON shift_offers (shift_id, employee_id) WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX shift_offers_employee_idx ON shift_offers (organisation_id, employee_id, status);--> statement-breakpoint
CREATE INDEX shift_offers_shift_idx ON shift_offers (organisation_id, shift_id);
