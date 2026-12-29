-- Migration: Store viewable Kiosk Exit Admin PIN alongside its hash in public.face_kiosk_settings
-- Protected by existing RLS policies (user_can_manage_gym(gym_id)) so only authenticated
-- gym owners/staff can view or update their gym's kiosk exit passcode.

ALTER TABLE public.face_kiosk_settings
  ADD COLUMN IF NOT EXISTS kiosk_exit_pin text
  CHECK (kiosk_exit_pin IS NULL OR kiosk_exit_pin ~ '^[0-9]{4,8}$');

ALTER TABLE public.face_kiosk_settings
  DROP COLUMN IF EXISTS kiosk_exit_pin_hash;
