-- Migration: Add automatic check-out support after a minimum of 5 minutes
-- If a member is currently logged_in today (check_out IS NULL) and scans again
-- >= 5 minutes after check-in, update the existing row to status = 'logged_out'.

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
  v_time_text text;
  v_effective_status text;
  v_elapsed_minutes numeric;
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
        'action', CASE WHEN v_existing.check_out IS NOT NULL THEN 'checked_out' ELSE 'checked_in' END,
        'already_synced', true,
        'duplicate', false,
        'attendance_id', v_existing.id,
        'check_in', v_existing.check_in,
        'check_out', v_existing.check_out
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

  v_time_text := COALESCE(
    NULLIF(trim(p_check_in_display), ''),
    to_char(p_occurred_at AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM')
  );

  IF v_effective_status NOT IN ('active', 'trial', 'expired') THEN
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

  -- Check the most recent attendance row for this member today (or within cooldown)
  SELECT * INTO v_existing
  FROM public.attendance_logs a
  WHERE a.gym_id = p_gym_id
    AND a.person_id = p_member_id
    AND a.person_type = 'member'
    AND (
      a.date = p_event_date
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
    -- If currently checked in (no check_out yet)
    IF v_existing.check_out IS NULL THEN
      v_elapsed_minutes := EXTRACT(EPOCH FROM (p_occurred_at - v_existing.created_at)) / 60.0;

      IF v_elapsed_minutes >= 5 THEN
        UPDATE public.attendance_logs
        SET
          check_out = v_time_text,
          logout_time = v_time_text,
          status = 'logged_out'
        WHERE id = v_existing.id;

        UPDATE public.members
        SET last_visit = GREATEST(COALESCE(last_visit, p_occurred_at), p_occurred_at)
        WHERE id = p_member_id AND gym_id = p_gym_id;

        RETURN jsonb_build_object(
          'allowed', true,
          'action', 'checked_out',
          'duplicate', false,
          'already_synced', false,
          'attendance_id', v_existing.id,
          'check_in', v_existing.check_in,
          'check_out', v_time_text,
          'member_name', v_full_name,
          'member_status', v_effective_status
        );
      ELSE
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
    END IF;

    -- Already checked out today: block duplicate unless same-day duplicates are disabled and cooldown passed
    IF COALESCE(v_settings.prevent_same_day_duplicate, true) AND v_existing.date = p_event_date THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason', 'duplicate_checkin',
        'duplicate', true,
        'existing_check_in', v_existing.check_in,
        'existing_check_out', v_existing.check_out,
        'attendance_id', v_existing.id,
        'member_name', v_full_name,
        'member_status', v_effective_status
      );
    END IF;
  END IF;

  INSERT INTO public.attendance_logs (
    person_id, person_type, person_name, check_in, login_time, date, created_at,
    gym_id, status, verification_method, confidence_score, liveness_score,
    kiosk_device_id, client_event_id
  )
  VALUES (
    p_member_id, 'member', v_full_name, v_time_text, v_time_text, p_event_date, p_occurred_at,
    p_gym_id, 'logged_in', COALESCE(p_verification_method, 'face_ai'), p_confidence_score, p_liveness_score,
    p_kiosk_device_id, p_client_event_id
  )
  RETURNING id INTO v_inserted_id;

  UPDATE public.members
  SET last_visit = GREATEST(COALESCE(last_visit, p_occurred_at), p_occurred_at)
  WHERE id = p_member_id AND gym_id = p_gym_id;

  -- Allow expired member check-in, log attendance, and notify both owner & receptionist
  -- (deduplicated per member for 5 minutes to avoid duplicate alerts)
  IF v_effective_status = 'expired' AND NOT EXISTS (
    SELECT 1
    FROM public.notifications n
    WHERE n.gym_id = p_gym_id
      AND n.member_id = p_member_id
      AND n.type = 'attendance'
      AND n.severity = 'danger'
      AND n.title LIKE 'Expired Member Check-in:%'
      AND n.created_at >= (NOW() - interval '5 minutes')
  ) THEN
    INSERT INTO public.notifications (
      gym_id,
      member_id,
      type,
      title,
      message,
      severity,
      time,
      read
    )
    VALUES (
      p_gym_id,
      p_member_id,
      'attendance',
      'Expired Member Check-in: ' || COALESCE(NULLIF(trim(v_full_name), ''), 'Member'),
      COALESCE(NULLIF(trim(v_full_name), ''), 'A member')
        || ' checked in at ' || v_time_text
        || CASE COALESCE(p_verification_method, 'face_ai')
             WHEN 'face_ai' THEN ' via Face AI'
             WHEN 'member_pin' THEN ' via Kiosk PIN'
             ELSE ''
           END
        || ', but membership expired'
        || CASE
             WHEN v_member.plan_expires_on IS NOT NULL THEN ' on ' || to_char(v_member.plan_expires_on, 'YYYY-MM-DD')
             ELSE ''
           END
        || '. Please renew at reception.',
      'danger',
      NOW(),
      FALSE
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed', true,
    'action', 'checked_in',
    'duplicate', false,
    'already_synced', false,
    'attendance_id', v_inserted_id,
    'check_in', v_time_text,
    'member_name', v_full_name,
    'member_status', v_effective_status,
    'plan_expires_on', v_member.plan_expires_on
  );
END;
$$;
