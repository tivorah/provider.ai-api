-- A business can have its own contact email, separate from the sign-in email of the person who owns it.
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS contact_email text;
