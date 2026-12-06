-- Homes: the houses a provider runs supported living (SIL) in, or that are Specialist Disability Accommodation (SDA).
-- Each home has rooms; each room has a history of who lived in it, with move-in and move-out dates. A room nobody
-- lives in today is a vacancy. Homes are archived, never deleted: who lived where is part of the care record.
CREATE TABLE IF NOT EXISTS homes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'sil' CHECK (kind IN ('sil', 'sda', 'sil_sda', 'respite', 'other')),
  -- The SDA design category, when the home is SDA-enrolled.
  sda_category text CHECK (sda_category IN ('basic', 'improved_liveability', 'fully_accessible', 'robust', 'high_physical_support')),
  address_line text NOT NULL DEFAULT '',
  suburb text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT '',
  postcode text NOT NULL DEFAULT '',
  phone text,
  -- The house (or team) leader responsible for it.
  manager_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  -- Who owns the property: the SDA provider or landlord the provider leases from.
  landlord text,
  lease_starts_on date,
  lease_ends_on date,
  -- How many staff usually support the home, as people see it, e.g. "1:3 days, 1 active overnight".
  staffing text,
  features text[] NOT NULL DEFAULT ARRAY[]::text[],
  -- Getting in, parking, alarm codes kept elsewhere: what a new worker needs on the first shift.
  access_notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (lease_ends_on IS NULL OR lease_starts_on IS NULL OR lease_ends_on > lease_starts_on)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS homes_org_status_name_idx ON homes (organisation_id, status, name);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS home_rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  home_id uuid NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  name text NOT NULL,
  features text[] NOT NULL DEFAULT ARRAY[]::text[],
  -- Rent and board per week, in dollars.
  weekly_rent numeric(10,2),
  -- A room can be taken off offer (repairs, kept for a sibling) without anyone living in it.
  available boolean NOT NULL DEFAULT true,
  notes text,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS home_rooms_home_idx ON home_rooms (home_id, position);--> statement-breakpoint
-- Who lived in which room and when. No move-out date means they live there now (or will, from the move-in date).
-- Overlaps (two people in one room, or one person in two rooms) are refused by Provider.ai when saving.
CREATE TABLE IF NOT EXISTS home_residencies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  home_id uuid NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES home_rooms(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  moves_in_on date NOT NULL,
  moves_out_on date,
  move_out_reason text,
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (moves_out_on IS NULL OR moves_out_on > moves_in_on)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS home_residencies_room_idx ON home_residencies (room_id, moves_in_on);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS home_residencies_participant_idx ON home_residencies (organisation_id, participant_id, moves_in_on);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS home_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  home_id uuid NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'general' CHECK (category IN ('general', 'maintenance', 'safety', 'handover')),
  body text NOT NULL,
  -- Maintenance and safety notes stay open until someone marks them done.
  resolved_at timestamptz,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  author_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS home_notes_home_created_idx ON home_notes (home_id, created_at DESC);--> statement-breakpoint
-- `content` holds the file bytes. Every read except the download names its columns so the bytes are never loaded by accident.
CREATE TABLE IF NOT EXISTS home_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  home_id uuid NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'other' CHECK (category IN ('lease', 'sda', 'safety', 'inspection', 'insurance', 'floor_plan', 'other')),
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  content bytea NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS home_documents_home_created_idx ON home_documents (home_id, created_at DESC);
