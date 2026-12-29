-- Migration: Remove member_biometric_consents table and consent enforcement triggers
-- Run this in your Supabase SQL Editor to simplify biometric enrollment without consent gating.

-- 1. Drop triggers first
DROP TRIGGER IF EXISTS trg_enforce_consent_on_template ON public.member_face_templates;
DROP TRIGGER IF EXISTS trg_purge_template_on_revocation ON public.member_biometric_consents;

-- 2. Drop trigger functions
DROP FUNCTION IF EXISTS public.enforce_biometric_consent_before_template();
DROP FUNCTION IF EXISTS public.purge_template_on_consent_revocation();

-- 3. Remove from supabase_realtime publication if present
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'member_biometric_consents'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.member_biometric_consents;
  END IF;
END $$;

-- 4. Drop the table
DROP TABLE IF EXISTS public.member_biometric_consents CASCADE;