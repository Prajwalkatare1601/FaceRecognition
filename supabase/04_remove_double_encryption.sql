-- Migration: Remove double client-side passphrase encryption from biometric tables
-- Stores normalized 512-D face embeddings directly in public.member_face_templates
-- and removes vault sentinel columns from public.face_kiosk_settings.

-- 1. Update member_face_templates to store poses and centroid directly as JSONB
ALTER TABLE public.member_face_templates
  ADD COLUMN IF NOT EXISTS poses jsonb,
  ADD COLUMN IF NOT EXISTS centroid jsonb;

-- Drop old client-side encryption columns
ALTER TABLE public.member_face_templates
  DROP COLUMN IF EXISTS encrypted_embedding,
  DROP COLUMN IF EXISTS encryption_iv,
  DROP COLUMN IF EXISTS encryption_salt,
  DROP COLUMN IF EXISTS key_fingerprint;

-- 2. Remove vault passphrase sentinel columns from face_kiosk_settings
ALTER TABLE public.face_kiosk_settings
  DROP COLUMN IF EXISTS key_verification_cipher,
  DROP COLUMN IF EXISTS key_verification_iv,
  DROP COLUMN IF EXISTS key_verification_salt,
  DROP COLUMN IF EXISTS key_fingerprint;
