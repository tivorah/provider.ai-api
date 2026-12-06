-- When each worker can work: weekly time windows, and dates they are away. Matching (the open-shift bot, Sage and
-- the roster builder) only picks people who are available; the roster warns when someone is assigned outside it.
CREATE TABLE worker_availability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  -- ISO weekday: 1 is Monday, 7 is Sunday.
  weekday smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  starts text NOT NULL CHECK (starts ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  -- 24:00 means until midnight.
  ends text NOT NULL CHECK ((ends ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR ends = '24:00') AND ends > starts),
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX worker_availability_employee_idx ON worker_availability (organisation_id, employee_id, weekday);--> statement-breakpoint
-- Whether the worker has said when they can work. Before they do, matching treats them as available.
CREATE TABLE worker_availability_set (
  employee_id uuid PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE worker_leave (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on),
  kind text NOT NULL DEFAULT 'leave' CHECK (kind IN ('leave', 'unavailable')),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 120),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX worker_leave_employee_idx ON worker_leave (organisation_id, employee_id, ends_on);
