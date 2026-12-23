import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  AttendanceRpcResult,
  FaceKioskSettings,
  Member,
  MemberBiometricConsent,
  MemberFaceTemplateRow,
  OfflineAttendanceQueueItem,
} from '../types/database';
import { getSupabaseClient } from './supabase';

interface SetMeFitOfflineDB extends DBSchema {
  members_cache: {
    key: string; // `${gymId}:${member.id}`
    value: Member;
    indexes: { 'by-gym': string };
  };
  encrypted_templates_cache: {
    key: string; // `${gymId}:${member_id}`
    value: MemberFaceTemplateRow;
    indexes: { 'by-gym': string };
  };
  consents_cache: {
    key: string; // `${gymId}:${member_id}`
    value: MemberBiometricConsent;
    indexes: { 'by-gym': string };
  };
  kiosk_settings_cache: {
    key: string; // gymId
    value: FaceKioskSettings;
  };
  local_checkin_ledger: {
    key: string; // `${gymId}:${memberId}:${eventDate}`
    value: {
      key: string;
      gymId: string;
      memberId: string;
      eventDate: string;
      occurredAt: string;
      checkInDisplay: string;
    };
    indexes: { 'by-gym': string };
  };
  attendance_outbox: {
    key: string; // clientEventId
    value: OfflineAttendanceQueueItem;
    indexes: { 'by-gym': string };
  };
}

let dbPromise: Promise<IDBPDatabase<SetMeFitOfflineDB>> | null = null;

function getDb(): Promise<IDBPDatabase<SetMeFitOfflineDB>> {
  if (!dbPromise) {
    dbPromise = openDB<SetMeFitOfflineDB>('setmefit_face_secure_cache_v1', 1, {
      upgrade(db) {
        const mStore = db.createObjectStore('members_cache');
        mStore.createIndex('by-gym', 'gym_id');

        const tStore = db.createObjectStore('encrypted_templates_cache');
        tStore.createIndex('by-gym', 'gym_id');

        const cStore = db.createObjectStore('consents_cache');
        cStore.createIndex('by-gym', 'gym_id');

        db.createObjectStore('kiosk_settings_cache', { keyPath: 'gym_id' });

        const ledgerStore = db.createObjectStore('local_checkin_ledger', { keyPath: 'key' });
        ledgerStore.createIndex('by-gym', 'gymId');

        const outboxStore = db.createObjectStore('attendance_outbox', {
          keyPath: 'clientEventId',
        });
        outboxStore.createIndex('by-gym', 'gymId');
      },
    });
  }
  return dbPromise;
}

export function getOrCreateKioskDeviceId(): string {
  const key = 'setmefit_kiosk_device_id';
  let id = localStorage.getItem(key);
  if (!id) {
    id = `android-kiosk-${crypto.randomUUID().slice(0, 8)}`;
    localStorage.setItem(key, id);
  }
  return id;
}

export async function cacheGymSnapshotOffline(params: {
  gymId: string;
  members: Member[];
  encryptedTemplates: MemberFaceTemplateRow[];
  consents: MemberBiometricConsent[];
  settings: FaceKioskSettings | null;
}): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(
    ['members_cache', 'encrypted_templates_cache', 'consents_cache', 'kiosk_settings_cache'],
    'readwrite'
  );

  // Clear previous snapshot for this gym so deleted templates or revoked consents are immediately purged locally
  const oldMemberKeys = await tx.objectStore('members_cache').index('by-gym').getAllKeys(params.gymId);
  for (const k of oldMemberKeys) await tx.objectStore('members_cache').delete(k);

  const oldTplKeys = await tx
    .objectStore('encrypted_templates_cache')
    .index('by-gym')
    .getAllKeys(params.gymId);
  for (const k of oldTplKeys) await tx.objectStore('encrypted_templates_cache').delete(k);

  const oldConsentKeys = await tx
    .objectStore('consents_cache')
    .index('by-gym')
    .getAllKeys(params.gymId);
  for (const k of oldConsentKeys) await tx.objectStore('consents_cache').delete(k);

  for (const m of params.members) {
    await tx.objectStore('members_cache').put(m, `${params.gymId}:${m.id}`);
  }
  for (const t of params.encryptedTemplates) {
    await tx.objectStore('encrypted_templates_cache').put(t, `${params.gymId}:${t.member_id}`);
  }
  for (const c of params.consents) {
    await tx.objectStore('consents_cache').put(c, `${params.gymId}:${c.member_id}`);
  }
  if (params.settings) {
    await tx.objectStore('kiosk_settings_cache').put(params.settings);
  }

  await tx.done;
}

export async function loadCachedGymSnapshot(gymId: string): Promise<{
  members: Member[];
  encryptedTemplates: MemberFaceTemplateRow[];
  consents: MemberBiometricConsent[];
  settings: FaceKioskSettings | null;
}> {
  const db = await getDb();
  const [members, encryptedTemplates, consents, settings] = await Promise.all([
    db.getAllFromIndex('members_cache', 'by-gym', gymId),
    db.getAllFromIndex('encrypted_templates_cache', 'by-gym', gymId),
    db.getAllFromIndex('consents_cache', 'by-gym', gymId),
    db.get('kiosk_settings_cache', gymId),
  ]);
  return {
    members,
    encryptedTemplates,
    consents,
    settings: settings ?? null,
  };
}

export async function checkLocalDuplicateLedger(params: {
  gymId: string;
  memberId: string;
  eventDate: string;
  cooldownMinutes: number;
  preventSameDay: boolean;
  nowMs?: number;
}): Promise<{ duplicate: boolean; existingCheckIn?: string }> {
  const db = await getDb();
  const key = `${params.gymId}:${params.memberId}:${params.eventDate}`;
  const entry = await db.get('local_checkin_ledger', key);
  if (!entry) return { duplicate: false };

  if (params.preventSameDay) {
    return { duplicate: true, existingCheckIn: entry.checkInDisplay };
  }

  const now = params.nowMs ?? Date.now();
  const elapsedMin = (now - new Date(entry.occurredAt).getTime()) / 60_000;
  if (elapsedMin < params.cooldownMinutes) {
    return { duplicate: true, existingCheckIn: entry.checkInDisplay };
  }

  return { duplicate: false };
}

export async function recordLocalLedgerCheckIn(params: {
  gymId: string;
  memberId: string;
  eventDate: string;
  occurredAt: string;
  checkInDisplay: string;
}): Promise<void> {
  const db = await getDb();
  await db.put('local_checkin_ledger', {
    key: `${params.gymId}:${params.memberId}:${params.eventDate}`,
    ...params,
  });
}

export async function enqueueOfflineAttendance(item: OfflineAttendanceQueueItem): Promise<void> {
  const db = await getDb();
  await db.put('attendance_outbox', item);
}

export async function getOfflineOutboxItems(gymId?: string): Promise<OfflineAttendanceQueueItem[]> {
  const db = await getDb();
  if (gymId) {
    return db.getAllFromIndex('attendance_outbox', 'by-gym', gymId);
  }
  return db.getAll('attendance_outbox');
}

export function formatLocalDateISO(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatCheckInTime12h(d: Date): string {
  return d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Validates membership locally first (for instant offline resilience),
 * checks local duplicate ledger, attempts live Supabase RPC check-in,
 * and falls back seamlessly to the persistent encrypted/idempotent offline outbox on network error.
 */
export async function validateAndRecordAttendance(params: {
  gymId: string;
  member: Member;
  settings: FaceKioskSettings | null;
  verificationMethod: 'face_ai' | 'member_pin' | 'manual';
  confidenceScore: number | null;
  livenessScore: number | null;
  isOnline: boolean;
}): Promise<{
  outcome: 'checked_in' | 'queued_offline' | 'duplicate' | 'expired' | 'frozen' | 'error';
  checkInTime?: string;
  existingCheckIn?: string;
  effectiveStatus: string;
  message: string;
}> {
  const { gymId, member, settings, verificationMethod, confidenceScore, livenessScore } = params;
  const now = new Date();
  const eventDate = formatLocalDateISO(now);
  const checkInDisplay = formatCheckInTime12h(now);
  const occurredAt = now.toISOString();
  const fullName = `${member.first_name} ${member.last_name ?? ''}`.trim();

  // 1. Validate membership status & expiration date
  let effectiveStatus: string = member.status;
  if (member.plan_expires_on && member.plan_expires_on < eventDate) {
    effectiveStatus = 'expired';
  }

  if (effectiveStatus === 'expired') {
    return {
      outcome: 'expired',
      effectiveStatus: 'expired',
      message: `Membership expired${member.plan_expires_on ? ` on ${member.plan_expires_on}` : ''}. Please renew at reception.`,
    };
  }

  if (effectiveStatus === 'frozen') {
    return {
      outcome: 'frozen',
      effectiveStatus: 'frozen',
      message: 'Membership is currently frozen. Please see the front desk to unfreeze.',
    };
  }

  // 2. Local duplicate ledger check (covers both offline check-ins and sub-second double scans)
  const cooldownMinutes = settings?.duplicate_cooldown_minutes ?? 180;
  const preventSameDay = settings?.prevent_same_day_duplicate ?? true;
  const localDup = await checkLocalDuplicateLedger({
    gymId,
    memberId: member.id,
    eventDate,
    cooldownMinutes,
    preventSameDay,
  });

  if (localDup.duplicate) {
    return {
      outcome: 'duplicate',
      existingCheckIn: localDup.existingCheckIn,
      effectiveStatus,
      message: `Already checked in today${localDup.existingCheckIn ? ` at ${localDup.existingCheckIn}` : ''}. Have a great workout!`,
    };
  }

  const clientEventId = crypto.randomUUID();
  const kioskDeviceId = getOrCreateKioskDeviceId();
  const supabase = getSupabaseClient();

  // 3. Attempt live Supabase atomic RPC when online
  if (params.isOnline && supabase) {
    try {
      const { data, error } = await supabase.rpc('record_verified_attendance', {
        p_gym_id: gymId,
        p_member_id: member.id,
        p_verification_method: verificationMethod,
        p_confidence_score: confidenceScore,
        p_liveness_score: livenessScore,
        p_kiosk_device_id: kioskDeviceId,
        p_client_event_id: clientEventId,
        p_occurred_at: occurredAt,
        p_check_in_display: checkInDisplay,
        p_event_date: eventDate,
      });

      if (error) throw error;

      const rpc = data as AttendanceRpcResult;
      if (rpc.allowed) {
        await recordLocalLedgerCheckIn({
          gymId,
          memberId: member.id,
          eventDate,
          occurredAt,
          checkInDisplay: rpc.check_in ?? checkInDisplay,
        });
        return {
          outcome: 'checked_in',
          checkInTime: rpc.check_in ?? checkInDisplay,
          effectiveStatus: rpc.member_status ?? effectiveStatus,
          message: `Checked in at ${rpc.check_in ?? checkInDisplay}`,
        };
      }

      if (rpc.reason === 'duplicate_checkin') {
        await recordLocalLedgerCheckIn({
          gymId,
          memberId: member.id,
          eventDate,
          occurredAt,
          checkInDisplay: rpc.existing_check_in ?? checkInDisplay,
        });
        return {
          outcome: 'duplicate',
          existingCheckIn: rpc.existing_check_in,
          effectiveStatus: rpc.member_status ?? effectiveStatus,
          message: `Already checked in today${rpc.existing_check_in ? ` at ${rpc.existing_check_in}` : ''}.`,
        };
      }

      if (rpc.reason === 'expired' || rpc.reason === 'frozen') {
        return {
          outcome: rpc.reason,
          effectiveStatus: rpc.reason,
          message:
            rpc.reason === 'expired'
              ? `Membership expired${rpc.plan_expires_on ? ` on ${rpc.plan_expires_on}` : ''}. Please renew at reception.`
              : 'Membership is currently frozen. Please see the front desk.',
        };
      }

      return {
        outcome: 'error',
        effectiveStatus,
        message: `Check-in declined (${rpc.reason ?? 'unknown'}).`,
      };
    } catch {
      // Network failure during request -> fall through to resilient offline queue
    }
  }

  // 4. Offline or transient network error -> queue securely for automatic sync
  await enqueueOfflineAttendance({
    clientEventId,
    gymId,
    memberId: member.id,
    memberName: fullName,
    verificationMethod,
    confidenceScore,
    livenessScore,
    kioskDeviceId,
    occurredAt,
    checkInDisplay,
    eventDate,
    retryCount: 0,
  });

  await recordLocalLedgerCheckIn({
    gymId,
    memberId: member.id,
    eventDate,
    occurredAt,
    checkInDisplay,
  });

  return {
    outcome: 'queued_offline',
    checkInTime: checkInDisplay,
    effectiveStatus,
    message: `Checked in offline at ${checkInDisplay} — will sync automatically when network reconnects.`,
  };
}

let syncInFlight = false;

export async function syncOfflineAttendanceOutbox(gymId?: string): Promise<{
  synced: number;
  remaining: number;
}> {
  if (syncInFlight) {
    const items = await getOfflineOutboxItems(gymId);
    return { synced: 0, remaining: items.length };
  }

  const supabase = getSupabaseClient();
  if (!supabase) {
    const items = await getOfflineOutboxItems(gymId);
    return { synced: 0, remaining: items.length };
  }

  syncInFlight = true;
  let synced = 0;

  try {
    const db = await getDb();
    const items = await getOfflineOutboxItems(gymId);
    items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

    for (const item of items) {
      try {
        const { data, error } = await supabase.rpc('record_verified_attendance', {
          p_gym_id: item.gymId,
          p_member_id: item.memberId,
          p_verification_method: item.verificationMethod,
          p_confidence_score: item.confidenceScore,
          p_liveness_score: item.livenessScore,
          p_kiosk_device_id: item.kioskDeviceId,
          p_client_event_id: item.clientEventId,
          p_occurred_at: item.occurredAt,
          p_check_in_display: item.checkInDisplay,
          p_event_date: item.eventDate,
        });

        if (error) {
          throw error;
        }

        const rpc = data as AttendanceRpcResult;
        // Whether newly inserted, idempotently already_synced, or resolved as duplicate/expired on server,
        // the server has authoritatively processed this event, so remove from outbox.
        if (rpc && (rpc.allowed || rpc.reason)) {
          await db.delete('attendance_outbox', item.clientEventId);
          synced++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Sync failed';
        await db.put('attendance_outbox', {
          ...item,
          retryCount: item.retryCount + 1,
          lastError: msg,
        });
      }
    }

    const remaining = (await getOfflineOutboxItems(gymId)).length;
    return { synced, remaining };
  } finally {
    syncInFlight = false;
  }
}
