-- ============================================================================
-- SetMeFit Face - Additive Migration for Existing Live ApexGym Database
-- DO NOT run on standalone test DB (01_standalone_test_schema.sql already includes this).
-- Run this ONLY when you are ready to integrate SetMeFit Face into your live ApexGym project.
-- Non-destructive: preserves all existing gyms, members, staff, and attendance_logs data.
-- ============================================================================

-- 1. Add optional face-verification & idempotent sync columns to existing attendance_logs
ALTER TABLE public.attendance_logs
  ADD COLUMN IF NOT EXISTS verification_method text DEFAULT 'manual'
    CHECK (verification_method IN ('face_ai', 'member_pin', 'manual')),
  ADD COLUMN IF NOT EXISTS confidence_score numeric(5,4),
  ADD COLUMN IF NOT EXISTS liveness_score numeric(5,4),
  ADD COLUMN IF NOT EXISTS kiosk_device_id text,
  ADD COLUMN IF NOT EXISTS client_event_id text;

CREATE UNIQUE INDEX IF NOT EXISTS attendance_logs_client_event_id_uidx
  ON public.attendance_logs (client_event_id)
  WHERE client_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attendance_logs_gym_date_person_idx
  ON public.attendance_logs (gym_id, date, person_id);

-- 2. New Isolated Biometric Consent, Encrypted Face Templates & Kiosk Settings Tables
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

-- Foreign-key & lookup indexes
CREATE INDEX IF NOT EXISTS biometric_consents_gym_member_idx ON public.member_biometric_consents (gym_id, member_id);
CREATE INDEX IF NOT EXISTS biometric_consents_member_id_idx ON public.member_biometric_consents (member_id);
CREATE INDEX IF NOT EXISTS biometric_consents_recorded_by_idx ON public.member_biometric_consents (recorded_by) WHERE recorded_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS face_templates_gym_member_idx ON public.member_face_templates (gym_id, member_id);
CREATE INDEX IF NOT EXISTS face_templates_member_id_idx ON public.member_face_templates (member_id);
CREATE INDEX IF NOT EXISTS face_templates_enrolled_by_idx ON public.member_face_templates (enrolled_by) WHERE enrolled_by IS NOT NULL;

-- 3. Consent Enforcement Triggers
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

-- 4. Gym Authorization Helper (Reuses existing ApexGym public.is_active_receptionist)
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

-- 5. Strict Gym-Level RLS on New Biometric Tables
ALTER TABLE public.member_biometric_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_face_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.face_kiosk_settings ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.member_biometric_consents,
  public.member_face_templates,
  public.face_kiosk_settings
TO authenticated;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'member_biometric_consents',
    'member_face_templates',
    'face_kiosk_settings'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "%s_select_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_select_gym" ON public.%I FOR SELECT TO authenticated USING ((SELECT public.user_can_manage_gym(gym_id)));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_insert_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_insert_gym" ON public.%I FOR INSERT TO authenticated WITH CHECK ((SELECT public.user_can_manage_gym(gym_id)));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_update_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_update_gym" ON public.%I FOR UPDATE TO authenticated USING ((SELECT public.user_can_manage_gym(gym_id))) WITH CHECK ((SELECT public.user_can_manage_gym(gym_id)));',
      t, t
    );

    EXECUTE format('DROP POLICY IF EXISTS "%s_delete_gym" ON public.%I;', t, t);
    EXECUTE format(
      'CREATE POLICY "%s_delete_gym" ON public.%I FOR DELETE TO authenticated USING ((SELECT public.user_can_manage_gym(gym_id)));',
      t, t
    );
  END LOOP;
END $$;

-- 6. Atomic Attendance Validation & Check-In RPC (Reuses existing members & attendance_logs)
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
    RETURN jsonb_build_object('allowed', false, 'reason', 'member_not_found');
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
    person_id, person_type, person_name, check_in, login_time, date, created_at,
    gym_id, status, verification_method, confidence_score, liveness_score,
    kiosk_device_id, client_event_id
  )
  VALUES (
    p_member_id, 'member', v_full_name, v_check_in_text, v_check_in_text, p_event_date, p_occurred_at,
    p_gym_id, 'logged_in', COALESCE(p_verification_method, 'face_ai'), p_confidence_score, p_liveness_score,
    p_kiosk_device_id, p_client_event_id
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

REVOKE EXECUTE ON FUNCTION public.record_verified_attendance(
  uuid, uuid, text, numeric, numeric, text, text, timestamptz, text, date
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.record_verified_attendance(
  uuid, uuid, text, numeric, numeric, text, text, timestamptz, text, date
) TO authenticated;

-- 7. Enable Supabase Realtime on biometric & attendance tables so faceScanner syncs instantly
DO $$
DECLARE
  rt_table text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH rt_table IN ARRAY ARRAY[
      'members',
      'member_biometric_consents',
      'member_face_templates',
      'face_kiosk_settings',
      'attendance_logs'
    ]
    LOOP
      IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = rt_table
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I;', rt_table);
      END IF;
    END LOOP;
  END IF;
END $$;
