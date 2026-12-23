export type MemberStatus = 'active' | 'expired' | 'frozen' | 'trial';
export type VerificationMethod = 'face_ai' | 'member_pin' | 'manual';
export type LivenessStrictness = 'standard' | 'strict';

export interface Gym {
  id: string;
  owner_id: string | null;
  name: string;
  slug: string | null;
  created_at: string;
}

export interface Plan {
  id: string;
  gym_id: string;
  name: string;
  duration: string;
  price: number;
  active: boolean;
}

export interface Member {
  id: string;
  member_id: number;
  first_name: string;
  last_name: string | null;
  phone: string | null;
  email: string | null;
  avatar_url: string | null;
  status: MemberStatus;
  plan_id: string | null;
  plan_start_date: string | null;
  plan_expires_on: string | null;
  pending_amount: number | null;
  last_visit: string | null;
  gym_id: string;
  gender: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface MemberBiometricConsent {
  id: string;
  gym_id: string;
  member_id: string;
  consent_granted: boolean;
  consent_version: string;
  consent_method: 'in_person_admin' | 'member_signed' | 'revoked';
  consented_by_note: string | null;
  recorded_by: string | null;
  granted_at: string | null;
  revoked_at: string | null;
  alternative_pin_hash: string | null;
  updated_at: string;
}

export interface MemberFaceTemplateRow {
  id: string;
  gym_id: string;
  member_id: string;
  encrypted_embedding: string;
  encryption_iv: string;
  encryption_salt: string;
  key_fingerprint: string;
  model_version: string;
  sample_count: number;
  quality_score: number | null;
  enrolled_by: string | null;
  enrolled_at: string;
  updated_at: string;
}

export interface FaceKioskSettings {
  gym_id: string;
  duplicate_cooldown_minutes: number;
  prevent_same_day_duplicate: boolean;
  match_threshold: number;
  liveness_strictness: LivenessStrictness;
  kiosk_exit_pin_hash: string | null;
  key_verification_cipher: string | null;
  key_verification_iv: string | null;
  key_verification_salt: string | null;
  key_fingerprint: string | null;
  updated_at: string;
}

export interface AttendanceLog {
  id: string;
  person_id: string;
  person_type: 'member' | 'staff';
  person_name: string | null;
  check_in: string;
  check_out: string | null;
  date: string;
  created_at: string;
  gym_id: string;
  status: string;
  verification_method?: VerificationMethod;
  confidence_score?: number | null;
  liveness_score?: number | null;
  kiosk_device_id?: string | null;
  client_event_id?: string | null;
}

export interface DecryptedMemberTemplate {
  memberId: string;
  gymId: string;
  centroid: Float32Array;
  poses: Float32Array[];
  sampleCount: number;
  updatedAt: string;
}

export interface AttendanceRpcResult {
  allowed: boolean;
  reason?: 'expired' | 'frozen' | 'duplicate_checkin' | 'member_not_found' | string;
  duplicate?: boolean;
  already_synced?: boolean;
  existing_check_in?: string;
  attendance_id?: string;
  check_in?: string;
  member_name?: string;
  member_status?: MemberStatus | string;
  plan_expires_on?: string | null;
}

export interface OfflineAttendanceQueueItem {
  clientEventId: string;
  gymId: string;
  memberId: string;
  memberName: string;
  verificationMethod: VerificationMethod;
  confidenceScore: number | null;
  livenessScore: number | null;
  kioskDeviceId: string;
  occurredAt: string;
  checkInDisplay: string;
  eventDate: string;
  retryCount: number;
  lastError?: string;
}
