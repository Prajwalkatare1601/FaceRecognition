-- ============================================================================
-- SetMeFit Face - Standalone Test Supabase Schema (Mirrors ApexGym + Biometrics)
-- Run this entire script in the Supabase SQL Editor of your new test project.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Enums (Exact match with ApexGym)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'member_status') THEN
    CREATE TYPE public.member_status AS ENUM ('active', 'expired', 'frozen', 'trial');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'staff_role') THEN
    CREATE TYPE public.staff_role AS ENUM ('trainer', 'receptionist', 'manager', 'cleaning');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payment_status') THEN
    CREATE TYPE public.payment_status AS ENUM ('paid', 'pending', 'failed');
  END IF;
END $$;

-- 2. Core ApexGym-Compatible Tables
CREATE TABLE IF NOT EXISTS public.gyms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  name text NOT NULL,
  slug text UNIQUE,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.gym_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id uuid UNIQUE REFERENCES public.gyms(id) ON DELETE CASCADE,
  name text DEFAULT 'SetMeFit Gym',
  address text,
  phone text,
  email text,
  theme_accent text DEFAULT '#10b981',
  logo_url text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id uuid REFERENCES public.gyms(id) ON DELETE CASCADE,
  name text NOT NULL,
  duration text NOT NULL,
  price numeric NOT NULL DEFAULT 0,
  joining_fee numeric DEFAULT 0,
  discount numeric DEFAULT 0,
  benefits text[] DEFAULT '{}'::text[],
  trainer_included boolean DEFAULT false,
  active boolean DEFAULT true,
  member_count integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text,
  email text UNIQUE,
  role public.staff_role NOT NULL DEFAULT 'receptionist',
  joined_on date DEFAULT CURRENT_DATE,
  salary numeric,
  shift text,
  status text DEFAULT 'active',
  assigned_members integer DEFAULT 0,
  performance_note text,
  avatar_url text,
  created_at timestamptz DEFAULT now(),
  gym_id uuid REFERENCES public.gyms(id) ON DELETE CASCADE,
  portal_access boolean DEFAULT false,
  auth_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  left_on date
);

CREATE SEQUENCE IF NOT EXISTS public.members_member_number_seq START WITH 1001;

CREATE TABLE IF NOT EXISTS public.members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name text NOT NULL,
  last_name text DEFAULT '',
  phone text,
  email text,
  avatar_url text,
  address text,
  joined_on date DEFAULT CURRENT_DATE,
  status public.member_status DEFAULT 'active',
  plan_id uuid REFERENCES public.plans(id) ON DELETE SET NULL,
  plan_start_date date DEFAULT CURRENT_DATE,
  plan_expires_on date,
  trainer_id uuid REFERENCES public.staff(id) ON DELETE SET NULL,
  pending_amount numeric DEFAULT 0,
  last_visit timestamptz,
  created_at timestamptz DEFAULT now(),
  gym_id uuid REFERENCES public.gyms(id) ON DELETE CASCADE,
  dob date,
  discount_applied numeric DEFAULT 0,
  member_id bigint NOT NULL DEFAULT nextval('public.members_member_number_seq'),
  marital_status text DEFAULT 'Single',
  gender text,
  anniversary_date date,
  pending_target_date date,
  deleted_at timestamptz,
  lead_by_staff_id uuid REFERENCES public.staff(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public.attendance_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL,
  person_type text NOT NULL CHECK (person_type = ANY (ARRAY['member'::text, 'staff'::text])),
  person_name text,
  check_in text NOT NULL,
  check_out text,
  date date DEFAULT CURRENT_DATE,
  created_at timestamptz DEFAULT now(),
  gym_id uuid REFERENCES public.gyms(id) ON DELETE CASCADE,
  status text DEFAULT 'logged_in',
  login_time text,
  login_lat double precision,
  login_lng double precision,
  login_accuracy double precision,
  login_address text,
  break_start_time text,
  break_start_lat double precision,
  break_start_lng double precision,
  break_end_time text,
  break_end_lat double precision,
  break_end_lng double precision,
  total_break_minutes integer DEFAULT 0,
  breaks jsonb DEFAULT '[]'::jsonb,
  logout_time text,
  logout_lat double precision,
  logout_lng double precision,
  logout_accuracy double precision,
  total_work_minutes integer DEFAULT 0,
  -- Additive SetMeFit Face verification & offline-idempotency columns
  verification_method text DEFAULT 'face_ai' CHECK (verification_method IN ('face_ai', 'member_pin', 'manual')),
  confidence_score numeric(5,4),
  liveness_score numeric(5,4),
  kiosk_device_id text,
  client_event_id text UNIQUE
);

-- 3. SetMeFit Face Biometric, Consent & Kiosk Tables
CREATE TABLE IF NOT EXISTS public.member_biometric_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id uuid NOT NULL REFERENCES public.gyms(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  consent_granted boolean NOT NULL DEFAULT false,
  consent_version text NOT NULL DEFAULT 'v1.0',
  consent_method text NOT NULL DEFAULT 'in_person_admin'
    CHECK (consent_method IN ('in_person_admin', 'member_signed', 'revoked')),
  consented_by_note text,
  recorded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  granted_at timestamptz,
  revoked_at timestamptz,
  alternative_pin_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_biometric_consents_gym_member_unique UNIQUE (gym_id, member_id)
);

-- Stores ONLY client-side AES-256-GCM encrypted ciphertext.
-- Raw biometric vectors and encryption keys NEVER touch Supabase.
CREATE TABLE IF NOT EXISTS public.member_face_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id uuid NOT NULL REFERENCES public.gyms(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  encrypted_embedding text NOT NULL,
  encryption_iv text NOT NULL,
  encryption_salt text NOT NULL,
  key_fingerprint text NOT NULL,
  model_version text NOT NULL DEFAULT 'mobilefacenet_arcface_512_v1',
  sample_count integer NOT NULL DEFAULT 3 CHECK (sample_count BETWEEN 1 AND 10),
  quality_score numeric(5,4),
  enrolled_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_face_templates_gym_member_unique UNIQUE (gym_id, member_id)
);

CREATE TABLE IF NOT EXISTS public.face_kiosk_settings (
  gym_id uuid PRIMARY KEY REFERENCES public.gyms(id) ON DELETE CASCADE,
  duplicate_cooldown_minutes integer NOT NULL DEFAULT 180 CHECK (duplicate_cooldown_minutes BETWEEN 1 AND 1440),
  prevent_same_day_duplicate boolean NOT NULL DEFAULT true,
  match_threshold numeric(4,3) NOT NULL DEFAULT 0.520 CHECK (match_threshold BETWEEN 0.350 AND 0.850),
  liveness_strictness text NOT NULL DEFAULT 'standard' CHECK (liveness_strictness IN ('standard', 'strict')),
  kiosk_exit_pin_hash text,
  key_verification_cipher text,
  key_verification_iv text,
  key_verification_salt text,
  key_fingerprint text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Indexes (Postgres Best Practices: FK columns, RLS filters, partial indexes)
CREATE INDEX IF NOT EXISTS gyms_owner_id_idx ON public.gyms (owner_id);
CREATE INDEX IF NOT EXISTS staff_gym_auth_idx ON public.staff (gym_id, auth_user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS plans_gym_id_idx ON public.plans (gym_id);
CREATE INDEX IF NOT EXISTS members_gym_active_idx ON public.members (gym_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS members_gym_member_num_idx ON public.members (gym_id, member_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS attendance_logs_gym_date_person_idx ON public.attendance_logs (gym_id, date, person_id);
CREATE INDEX IF NOT EXISTS attendance_logs_gym_created_idx ON public.attendance_logs (gym_id, created_at DESC);
CREATE INDEX IF NOT EXISTS biometric_consents_gym_member_idx ON public.member_biometric_consents (gym_id, member_id);
CREATE INDEX IF NOT EXISTS face_templates_gym_member_idx ON public.member_face_templates (gym_id, member_id);

-- 5. Consent Enforcement Trigger:
-- Automatically purge encrypted face template when consent is revoked,
-- and block inserting a face template unless active consent exists.
CREATE OR REPLACE FUNCTION public.enforce_biometric_consent_before_template()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.member_biometric_consents c
    WHERE c.gym_id = NEW.gym_id
      AND c.member_id = NEW.member_id
      AND c.consent_granted = true
  ) THEN
    RAISE EXCEPTION 'Biometric consent is required before storing a facial template for member %', NEW.member_id
      USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_consent_on_template ON public.member_face_templates;
CREATE TRIGGER trg_enforce_consent_on_template
  BEFORE INSERT OR UPDATE ON public.member_face_templates
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_biometric_consent_before_template();

CREATE OR REPLACE FUNCTION public.purge_template_on_consent_revocation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.consent_granted = false THEN
    DELETE FROM public.member_face_templates
    WHERE gym_id = NEW.gym_id AND member_id = NEW.member_id;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_purge_template_on_revocation ON public.member_biometric_consents;
CREATE TRIGGER trg_purge_template_on_revocation
  BEFORE UPDATE ON public.member_biometric_consents
  FOR EACH ROW
  EXECUTE FUNCTION public.purge_template_on_consent_revocation();

-- 6. Gym Authorization Helpers (Hardened RLS helper)
CREATE OR REPLACE FUNCTION public.is_active_receptionist(p_gym_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN (SELECT auth.uid()) IS NULL THEN false
    ELSE EXISTS (
      SELECT 1
      FROM public.staff s
      WHERE s.gym_id = p_gym_id
        AND s.role IN ('receptionist', 'manager')
        AND s.status = 'active'
        AND COALESCE(s.portal_access, true) = true
        AND s.auth_user_id = (SELECT auth.uid())
    )
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.is_active_receptionist(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_receptionist(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.user_can_manage_gym(p_gym_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN (SELECT auth.uid()) IS NULL THEN false
    ELSE EXISTS (
      SELECT 1 FROM public.gyms g
      WHERE g.id = p_gym_id AND g.owner_id = (SELECT auth.uid())
    ) OR public.is_active_receptionist(p_gym_id)
  END;
$$;

REVOKE EXECUTE ON FUNCTION public.user_can_manage_gym(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_can_manage_gym(uuid) TO authenticated;

-- 7. Enable Row-Level Security on ALL Tables (Strict Gym Isolation)
ALTER TABLE public.gyms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gym_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_biometric_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_face_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.face_kiosk_settings ENABLE ROW LEVEL SECURITY;

-- Grants for Data API access (RLS restricts rows per gym)
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.gyms,
  public.gym_settings,
  public.plans,
  public.staff,
  public.members,
  public.attendance_logs,
  public.member_biometric_consents,
  public.member_face_templates,
  public.face_kiosk_settings
TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.members_member_number_seq TO authenticated;

-- Gyms policies
DROP POLICY IF EXISTS "gyms_select_authorized" ON public.gyms;
CREATE POLICY "gyms_select_authorized" ON public.gyms
  FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR public.is_active_receptionist(id));

DROP POLICY IF EXISTS "gyms_insert_owner" ON public.gyms;
CREATE POLICY "gyms_insert_owner" ON public.gyms
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "gyms_update_owner" ON public.gyms;
CREATE POLICY "gyms_update_owner" ON public.gyms
  FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

-- Gym-scoped policies for all child tables
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'gym_settings',
    'plans',
    'staff',
    'members',
    'attendance_logs',
    'member_biometric_consents',
    'member_face_templates',
    'face_kiosk_settings'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "%s_select_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_select_gym" ON public.%I FOR SELECT TO authenticated USING (public.user_can_manage_gym(gym_id));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_insert_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_insert_gym" ON public.%I FOR INSERT TO authenticated WITH CHECK (public.user_can_manage_gym(gym_id));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_update_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_update_gym" ON public.%I FOR UPDATE TO authenticated USING (public.user_can_manage_gym(gym_id)) WITH CHECK (public.user_can_manage_gym(gym_id));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_delete_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_delete_gym" ON public.%I FOR DELETE TO authenticated USING (public.user_can_manage_gym(gym_id));',
      t, t
    );
  END LOOP;
END $$;

-- 8. Storage Bucket ('avatars') for Member Photos
INSERT INTO storage.buckets (id, name, public)
VALUES ('avatars', 'avatars', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "avatars_public_read" ON storage.objects;
CREATE POLICY "avatars_public_read" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'avatars');

DROP POLICY IF EXISTS "avatars_authenticated_insert" ON storage.objects;
CREATE POLICY "avatars_authenticated_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'avatars');

DROP POLICY IF EXISTS "avatars_authenticated_update" ON storage.objects;
CREATE POLICY "avatars_authenticated_update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'avatars')
  WITH CHECK (bucket_id = 'avatars');

-- 9. Atomic Membership Validation + Duplicate-Safe Attendance Recording RPC
CREATE OR REPLACE FUNCTION public.record_verified_attendance(
  p_gym_id uuid,
  p_member_id uuid,
  p_verification_method text DEFAULT 'face_ai',
  p_confidence_score numeric DEFAULT NULL,
  p_liveness_score numeric DEFAULT NULL,
  p_kiosk_device_id text DEFAULT NULL,
  p_client_event_id text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT now(),
  p_check_in_display text DEFAULT NULL,
  p_event_date date DEFAULT CURRENT_DATE
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_member public.members%ROWTYPE;
  v_settings public.face_kiosk_settings%ROWTYPE;
  v_existing public.attendance_logs%ROWTYPE;
  v_inserted_id uuid;
  v_full_name text;
  v_check_in_text text;
  v_effective_status text;
BEGIN
  IF NOT public.user_can_manage_gym(p_gym_id) THEN
    RAISE EXCEPTION 'Unauthorized gym access' USING ERRCODE = '42501';
  END IF;

  -- Idempotency check for offline sync replay
  IF p_client_event_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.attendance_logs
    WHERE client_event_id = p_client_event_id
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'allowed', true,
        'already_synced', true,
        'duplicate', false,
        'attendance_id', v_existing.id,
        'check_in', v_existing.check_in
      );
    END IF;
  END IF;

  SELECT * INTO v_member
  FROM public.members
  WHERE id = p_member_id
    AND gym_id = p_gym_id
    AND deleted_at IS NULL
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'member_not_found'
    );
  END IF;

  v_full_name := trim(coalesce(v_member.first_name, '') || ' ' || coalesce(v_member.last_name, ''));
  v_effective_status := v_member.status::text;

  IF v_member.plan_expires_on IS NOT NULL AND v_member.plan_expires_on < p_event_date THEN
    v_effective_status := 'expired';
  END IF;

  IF v_effective_status NOT IN ('active', 'trial') THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', v_effective_status,
      'member_name', v_full_name,
      'member_status', v_effective_status,
      'plan_expires_on', v_member.plan_expires_on
    );
  END IF;

  SELECT * INTO v_settings
  FROM public.face_kiosk_settings
  WHERE gym_id = p_gym_id;

  -- Duplicate check-in prevention (same-day and/or cooldown window)
  SELECT * INTO v_existing
  FROM public.attendance_logs a
  WHERE a.gym_id = p_gym_id
    AND a.person_id = p_member_id
    AND a.person_type = 'member'
    AND (
      (COALESCE(v_settings.prevent_same_day_duplicate, true) AND a.date = p_event_date)
      OR (
        a.created_at >= (
          p_occurred_at - make_interval(mins => COALESCE(v_settings.duplicate_cooldown_minutes, 180))
        )
        AND a.created_at <= (p_occurred_at + interval '5 minutes')
      )
    )
  ORDER BY a.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'duplicate_checkin',
      'duplicate', true,
      'existing_check_in', v_existing.check_in,
      'attendance_id', v_existing.id,
      'member_name', v_full_name,
      'member_status', v_effective_status
    );
  END IF;

  v_check_in_text := COALESCE(
    NULLIF(trim(p_check_in_display), ''),
    to_char(p_occurred_at AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM')
  );

  INSERT INTO public.attendance_logs (
    person_id,
    person_type,
    person_name,
    check_in,
    login_time,
    date,
    created_at,
    gym_id,
    status,
    verification_method,
    confidence_score,
    liveness_score,
    kiosk_device_id,
    client_event_id
  )
  VALUES (
    p_member_id,
    'member',
    v_full_name,
    v_check_in_text,
    v_check_in_text,
    p_event_date,
    p_occurred_at,
    p_gym_id,
    'logged_in',
    COALESCE(p_verification_method, 'face_ai'),
    p_confidence_score,
    p_liveness_score,
    p_kiosk_device_id,
    p_client_event_id
  )
  RETURNING id INTO v_inserted_id;

  UPDATE public.members
  SET last_visit = GREATEST(COALESCE(last_visit, p_occurred_at), p_occurred_at)
  WHERE id = p_member_id AND gym_id = p_gym_id;

  RETURN jsonb_build_object(
    'allowed', true,
    'duplicate', false,
    'already_synced', false,
    'attendance_id', v_inserted_id,
    'check_in', v_check_in_text,
    'member_name', v_full_name,
    'member_status', v_effective_status,
    'plan_expires_on', v_member.plan_expires_on
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.record_verified_attendance(
  uuid, uuid, text, numeric, numeric, text, text, timestamptz, text, date
) TO authenticated;

-- 10. One-Click Prototype Seeder: Creates a Test Gym + 12 Realistic Members
-- (10 Active/Trial members for Milestone 1 enrollment + 1 Expired + 1 Frozen)
CREATE OR REPLACE FUNCTION public.bootstrap_demo_gym_for_current_user(
  p_gym_name text DEFAULT 'SetMeFit Demo Gym'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_gym_id uuid;
  v_plan_monthly uuid;
  v_plan_quarterly uuid;
  v_plan_annual uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Must be signed in to bootstrap demo gym' USING ERRCODE = '42501';
  END IF;

  SELECT id INTO v_gym_id
  FROM public.gyms
  WHERE owner_id = v_uid
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_gym_id IS NOT NULL THEN
    RETURN v_gym_id;
  END IF;

  INSERT INTO public.gyms (owner_id, name, slug)
  VALUES (
    v_uid,
    COALESCE(NULLIF(trim(p_gym_name), ''), 'SetMeFit Demo Gym'),
    'setmefit-demo-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)
  )
  RETURNING id INTO v_gym_id;

  INSERT INTO public.gym_settings (gym_id, name, address, phone, theme_accent)
  VALUES (v_gym_id, p_gym_name, 'Indiranagar, Bengaluru', '+91 98765 43210', '#10b981');

  INSERT INTO public.face_kiosk_settings (gym_id)
  VALUES (v_gym_id);

  INSERT INTO public.plans (gym_id, name, duration, price)
  VALUES (v_gym_id, 'Monthly Pro', '1 Month', 2500)
  RETURNING id INTO v_plan_monthly;

  INSERT INTO public.plans (gym_id, name, duration, price)
  VALUES (v_gym_id, 'Quarterly Transformation', '3 Months', 6500)
  RETURNING id INTO v_plan_quarterly;

  INSERT INTO public.plans (gym_id, name, duration, price)
  VALUES (v_gym_id, 'Annual Elite', '12 Months', 18000)
  RETURNING id INTO v_plan_annual;

  INSERT INTO public.members (
    gym_id, first_name, last_name, phone, email, status, plan_id, plan_start_date, plan_expires_on, gender
  ) VALUES
    (v_gym_id, 'Aarav',   'Sharma',    '9845011101', 'aarav@example.com',   'active',  v_plan_annual,    CURRENT_DATE - 30,  CURRENT_DATE + 335, 'Male'),
    (v_gym_id, 'Priya',   'Nair',      '9845011102', 'priya@example.com',   'active',  v_plan_quarterly, CURRENT_DATE - 15,  CURRENT_DATE + 75,  'Female'),
    (v_gym_id, 'Rohan',   'Verma',     '9845011103', 'rohan@example.com',   'active',  v_plan_monthly,   CURRENT_DATE - 10,  CURRENT_DATE + 20,  'Male'),
    (v_gym_id, 'Ananya',  'Reddy',     '9845011104', 'ananya@example.com',  'active',  v_plan_annual,    CURRENT_DATE - 60,  CURRENT_DATE + 305, 'Female'),
    (v_gym_id, 'Vikram',  'Patel',     '9845011105', 'vikram@example.com',  'active',  v_plan_quarterly, CURRENT_DATE - 20,  CURRENT_DATE + 70,  'Male'),
    (v_gym_id, 'Sneha',   'Kulkarni',  '9845011106', 'sneha@example.com',   'active',  v_plan_monthly,   CURRENT_DATE - 5,   CURRENT_DATE + 25,  'Female'),
    (v_gym_id, 'Karthik', 'Gowda',     '9845011107', 'karthik@example.com', 'active',  v_plan_annual,    CURRENT_DATE - 45,  CURRENT_DATE + 320, 'Male'),
    (v_gym_id, 'Meera',   'Iyer',      '9845011108', 'meera@example.com',   'active',  v_plan_quarterly, CURRENT_DATE - 12,  CURRENT_DATE + 78,  'Female'),
    (v_gym_id, 'Aditya',  'Joshi',     '9845011109', 'aditya@example.com',  'active',  v_plan_monthly,   CURRENT_DATE - 8,   CURRENT_DATE + 22,  'Male'),
    (v_gym_id, 'Divya',   'Menon',     '9845011110', 'divya@example.com',   'trial',   v_plan_monthly,   CURRENT_DATE - 2,   CURRENT_DATE + 5,   'Female'),
    (v_gym_id, 'Rahul',   'Deshmukh',  '9845011111', 'rahul@example.com',   'expired', v_plan_monthly,   CURRENT_DATE - 45,  CURRENT_DATE - 15,  'Male'),
    (v_gym_id, 'Neha',    'Kapoor',    '9845011112', 'neha@example.com',    'frozen',  v_plan_quarterly, CURRENT_DATE - 40,  CURRENT_DATE + 50,  'Female');

  RETURN v_gym_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.bootstrap_demo_gym_for_current_user(text) TO authenticated;
