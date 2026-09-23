CREATE TYPE "public"."referral_status" AS ENUM('new', 'reviewing', 'waitlisted', 'accepted', 'declined', 'converted');
CREATE TYPE "public"."participant_status" AS ENUM('intake', 'active', 'inactive', 'exited');
CREATE TYPE "public"."plan_management" AS ENUM('agency', 'plan', 'self');
CREATE TYPE "public"."agreement_status" AS ENUM('draft', 'sent', 'active', 'superseded', 'ended');

CREATE TABLE "referrals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "first_name" text NOT NULL,
  "last_name" text NOT NULL,
  "email" text,
  "phone" text,
  "source" text NOT NULL,
  "requested_services" text[] DEFAULT ARRAY[]::text[] NOT NULL,
  "status" "referral_status" DEFAULT 'new' NOT NULL,
  "received_at" timestamp with time zone DEFAULT now() NOT NULL,
  "assigned_to" uuid REFERENCES "users"("id") ON DELETE set null,
  "notes" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "referrals_org_status_received_idx" ON "referrals" ("organisation_id", "status", "received_at");

CREATE TABLE "participants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "referral_id" uuid REFERENCES "referrals"("id") ON DELETE set null,
  "first_name" text NOT NULL,
  "last_name" text NOT NULL,
  "preferred_name" text,
  "date_of_birth" date,
  "ndis_number" text,
  "email" text,
  "phone" text,
  "status" "participant_status" DEFAULT 'intake' NOT NULL,
  "communication_preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "critical_alerts" text[] DEFAULT ARRAY[]::text[] NOT NULL,
  "exited_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "participants_org_status_name_idx" ON "participants" ("organisation_id", "status", "last_name", "first_name");
CREATE UNIQUE INDEX "participants_org_ndis_number_unique" ON "participants" ("organisation_id", "ndis_number");

CREATE TABLE "participant_representatives" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "participant_id" uuid NOT NULL REFERENCES "participants"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "relationship" text NOT NULL,
  "email" text,
  "phone" text,
  "is_primary" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "participant_representatives_org_participant_idx" ON "participant_representatives" ("organisation_id", "participant_id");

CREATE TABLE "participant_consents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "participant_id" uuid NOT NULL REFERENCES "participants"("id") ON DELETE cascade,
  "purpose" text NOT NULL,
  "granted" boolean NOT NULL,
  "effective_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "recorded_by" uuid NOT NULL REFERENCES "users"("id") ON DELETE restrict,
  "evidence_document_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "participant_consents_org_participant_idx" ON "participant_consents" ("organisation_id", "participant_id", "effective_at");

CREATE TABLE "participant_plans" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "participant_id" uuid NOT NULL REFERENCES "participants"("id") ON DELETE cascade,
  "plan_number" text,
  "management" "plan_management" NOT NULL,
  "starts_on" date NOT NULL,
  "ends_on" date NOT NULL,
  "total_budget" numeric(14,2) NOT NULL,
  "budget_structure" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "participant_plans_valid_dates" CHECK ("ends_on" >= "starts_on"),
  CONSTRAINT "participant_plans_nonnegative_budget" CHECK ("total_budget" >= 0)
);
CREATE INDEX "participant_plans_org_participant_dates_idx" ON "participant_plans" ("organisation_id", "participant_id", "starts_on", "ends_on");

CREATE TABLE "service_agreements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organisation_id" uuid NOT NULL REFERENCES "organisations"("id") ON DELETE cascade,
  "participant_id" uuid NOT NULL REFERENCES "participants"("id") ON DELETE restrict,
  "plan_id" uuid REFERENCES "participant_plans"("id") ON DELETE restrict,
  "version" text NOT NULL,
  "status" "agreement_status" DEFAULT 'draft' NOT NULL,
  "starts_on" date NOT NULL,
  "ends_on" date NOT NULL,
  "signed_at" timestamp with time zone,
  "signed_by_name" text,
  "terms" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_by" uuid NOT NULL REFERENCES "users"("id") ON DELETE restrict,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "service_agreements_valid_dates" CHECK ("ends_on" >= "starts_on")
);
CREATE UNIQUE INDEX "service_agreements_org_participant_version_unique" ON "service_agreements" ("organisation_id", "participant_id", "version");
CREATE INDEX "service_agreements_org_status_idx" ON "service_agreements" ("organisation_id", "status");
