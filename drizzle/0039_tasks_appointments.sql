-- Tasks: a to-do list for the team. Anyone can keep their own; managers can give tasks to others and see everyone's.
CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 200),
  notes text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  due_on date,
  assignee_id uuid REFERENCES users(id) ON DELETE SET NULL,
  participant_id uuid REFERENCES participants(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_name text NOT NULL DEFAULT '',
  done_at timestamptz,
  done_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_open_idx ON tasks (organisation_id, due_on) WHERE done_at IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks (organisation_id, assignee_id) WHERE done_at IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_done_idx ON tasks (organisation_id, done_at) WHERE done_at IS NOT NULL;--> statement-breakpoint
-- Appointments: meetings, plan reviews, medical and home visits, interviews and training, with who goes and for whom.
CREATE TABLE IF NOT EXISTS appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160),
  kind text NOT NULL DEFAULT 'meeting' CHECK (kind IN ('meeting', 'plan_review', 'medical', 'home_visit', 'interview', 'training', 'other')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  location text CHECK (location IS NULL OR char_length(location) <= 200),
  participant_id uuid REFERENCES participants(id) ON DELETE SET NULL,
  attendee_id uuid REFERENCES users(id) ON DELETE SET NULL,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'done', 'cancelled')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appointments_times CHECK (ends_at IS NULL OR ends_at > starts_at)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS appointments_when_idx ON appointments (organisation_id, starts_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS appointments_attendee_idx ON appointments (organisation_id, attendee_id, starts_at);--> statement-breakpoint
-- Live updates (see 0038): open dashboards refresh when a task or appointment changes.
do $$
declare
  watched text;
begin
  foreach watched in array array['tasks', 'appointments'] loop
    execute format('drop trigger if exists provider_announce_change on %I', watched);
    execute format('create trigger provider_announce_change after insert or update or delete on %I for each row execute function provider_announce_change()', watched);
  end loop;
end
$$;
