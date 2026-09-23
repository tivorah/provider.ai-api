CREATE TABLE IF NOT EXISTS "integration_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "provider" text NOT NULL,
  "status" text DEFAULT 'disconnected' NOT NULL,
  "external_tenant_id" text,
  "external_tenant_name" text,
  "access_token_encrypted" text,
  "refresh_token_encrypted" text,
  "access_token_expires_at" timestamptz,
  "scopes" text[] DEFAULT ARRAY[]::text[] NOT NULL,
  "settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "last_sync_at" timestamptz,
  "last_sync_status" text,
  "last_error" text,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "integration_connections_org_provider_unique" ON "integration_connections" ("organisation_id", "provider");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "integration_connections_external_tenant_idx" ON "integration_connections" ("external_tenant_id");
