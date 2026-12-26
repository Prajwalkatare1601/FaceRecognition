import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { Network } from '@capacitor/network';
import type {
  AttendanceLog,
  DecryptedMemberTemplate,
  FaceKioskSettings,
  Gym,
  Member,
  MemberBiometricConsent,
  MemberFaceTemplateRow,
} from '../types/database';
import {
  clearDeviceSupabaseConfig,
  getSupabaseClient,
  getSupabaseConfig,
  saveDeviceSupabaseConfig,
  type SupabaseConnectionConfig,
} from '../lib/supabase';
import {
  createKeyVerificationSentinel,
  decryptBiometricTemplate,
  verifyKeyAgainstSentinel,
} from '../lib/crypto';
import {
  cacheGymSnapshotOffline,
  getOfflineOutboxItems,
  loadCachedGymSnapshot,
  syncOfflineAttendanceOutbox,
} from '../lib/offlineStore';

const ACTIVE_GYM_STORAGE_KEY = 'setmefit_active_gym_id';
const BIO_PASSPHRASE_SESSION_KEY = 'setmefit_device_bio_passphrase';
const AUTO_KIOSK_STARTUP_KEY = 'setmefit_auto_kiosk_startup';

function gymScopedPassphraseKey(gymId: string): string {
  return `${BIO_PASSPHRASE_SESSION_KEY}:${gymId}`;
}

async function fetchAllPages<T>(
  queryPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>
): Promise<T[]> {
  const PAGE_SIZE = 1000;
  const all: T[] = [];
  let page = 0;
  while (true) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const { data, error } = await queryPage(from, to);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE_SIZE) break;
    page++;
  }
  return all;
}

interface GymContextValue {
  connectionConfig: SupabaseConnectionConfig | null;
  configureConnection: (url: string, key: string) => void;
  disconnectConnection: () => void;
  session: Session | null;
  user: User | null;
  authLoading: boolean;
  signOut: () => Promise<void>;
  gyms: Gym[];
  activeGym: Gym | null;
  setActiveGymId: (id: string) => void;
  members: Member[];
  consentsByMemberId: Map<string, MemberBiometricConsent>;
  templateRowsByMemberId: Map<string, MemberFaceTemplateRow>;
  decryptedGallery: DecryptedMemberTemplate[];
  kioskSettings: FaceKioskSettings | null;
  recentAttendance: AttendanceLog[];
  biometricKeyUnlocked: boolean;
  biometricPassphrase: string | null;
  biometricKeyError: string | null;
  unlockBiometricKey: (passphrase: string, persistOnDevice: boolean) => Promise<boolean>;
  lockBiometricKey: () => void;
  isOnline: boolean;
  pendingOfflineCount: number;
  dataLoading: boolean;
  dataError: string | null;
  refreshGymData: () => Promise<void>;
  bootstrapDemoGym: (gymName?: string) => Promise<void>;
  triggerOfflineSync: () => Promise<{ synced: number; remaining: number }>;
  autoStartKiosk: boolean;
  setAutoStartKiosk: (enabled: boolean) => void;
}

const GymContext = createContext<GymContextValue | null>(null);

export function GymProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [connectionConfig, setConnectionConfig] = useState<SupabaseConnectionConfig | null>(() =>
    getSupabaseConfig()
  );
  const [session, setSession] = useState<Session | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);

  const [gyms, setGyms] = useState<Gym[]>([]);
  const [activeGymId, setActiveGymIdState] = useState<string | null>(() =>
    localStorage.getItem(ACTIVE_GYM_STORAGE_KEY)
  );
  const [members, setMembers] = useState<Member[]>([]);
  const [consents, setConsents] = useState<MemberBiometricConsent[]>([]);
  const [templateRows, setTemplateRows] = useState<MemberFaceTemplateRow[]>([]);
  const [kioskSettings, setKioskSettings] = useState<FaceKioskSettings | null>(null);
  const [recentAttendance, setRecentAttendance] = useState<AttendanceLog[]>([]);

  const [biometricPassphrase, setBiometricPassphrase] = useState<string | null>(() =>
    localStorage.getItem(BIO_PASSPHRASE_SESSION_KEY)
  );
  const [decryptedGallery, setDecryptedGallery] = useState<DecryptedMemberTemplate[]>([]);
  const [biometricKeyUnlocked, setBiometricKeyUnlocked] = useState<boolean>(false);
  const [biometricKeyError, setBiometricKeyError] = useState<string | null>(null);

  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingOfflineCount, setPendingOfflineCount] = useState<number>(0);
  const [dataLoading, setDataLoading] = useState<boolean>(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [autoStartKiosk, setAutoStartKioskState] = useState<boolean>(
    () => localStorage.getItem(AUTO_KIOSK_STARTUP_KEY) === 'true'
  );

  const setAutoStartKiosk = useCallback((enabled: boolean) => {
    setAutoStartKioskState(enabled);
    localStorage.setItem(AUTO_KIOSK_STARTUP_KEY, enabled ? 'true' : 'false');
  }, []);

  const configureConnection = useCallback((url: string, key: string) => {
    saveDeviceSupabaseConfig(url, key);
    setConnectionConfig(getSupabaseConfig());
  }, []);

  const disconnectConnection = useCallback(() => {
    clearDeviceSupabaseConfig();
    setConnectionConfig(getSupabaseConfig());
    setSession(null);
    setGyms([]);
    setMembers([]);
    setTemplateRows([]);
    setDecryptedGallery([]);
  }, []);

  // Network listener (Capacitor native + standard web fallback)
  useEffect(() => {
    let mounted = true;
    void Network.getStatus()
      .then((status) => {
        if (mounted) setIsOnline(status.connected);
      })
      .catch(() => {});

    const listenerPromise = Network.addListener('networkStatusChange', (status) => {
      if (mounted) setIsOnline(status.connected);
    });

    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      mounted = false;
      void listenerPromise.then((h) => h.remove());
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Supabase Auth session listener
  useEffect(() => {
    const supabase = getSupabaseClient();
    if (!supabase) {
      setSession(null);
      setAuthLoading(false);
      return;
    }

    setAuthLoading(true);
    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setAuthLoading(false);
    });

    return () => {
      sub.subscription.unsubscribe();
    };
  }, [connectionConfig]);

  const activeGym = useMemo(
    () => gyms.find((g) => g.id === activeGymId) ?? gyms[0] ?? null,
    [gyms, activeGymId]
  );

  const setActiveGymId = useCallback((id: string) => {
    setActiveGymIdState(id);
    localStorage.setItem(ACTIVE_GYM_STORAGE_KEY, id);
  }, []);

  const refreshOutboxCount = useCallback(async (gymId?: string) => {
    const items = await getOfflineOutboxItems(gymId);
    setPendingOfflineCount(items.length);
  }, []);

  const refreshGymData = useCallback(async () => {
    const supabase = getSupabaseClient();
    if (!supabase || !session) return;

    setDataLoading(true);
    setDataError(null);

    try {
      const uid = session.user.id;
      const userEmail = (session.user.email ?? '').toLowerCase();

      // Resolve gyms owned by current user or where current user is active staff (safe even if RLS on gyms is disabled)
      const [ownedGymsRes, staffRowsRes] = await Promise.all([
        supabase
          .from('gyms')
          .select('id, owner_id, name, slug, created_at')
          .eq('owner_id', uid)
          .order('created_at', { ascending: false }),
        supabase
          .from('staff')
          .select('gym_id, email, auth_user_id, role, status')
          .eq('status', 'active'),
      ]);

      if (ownedGymsRes.error) throw ownedGymsRes.error;

      let loadedGyms = (ownedGymsRes.data ?? []) as Gym[];

      const staffGymIds = (staffRowsRes.data ?? [])
        .filter(
          (s: { gym_id?: string; auth_user_id?: string | null; email?: string | null }) =>
            Boolean(s.gym_id) &&
            (s.auth_user_id === uid || (userEmail && (s.email ?? '').toLowerCase() === userEmail))
        )
        .map((s: { gym_id: string }) => s.gym_id);

      const missingStaffGymIds = staffGymIds.filter(
        (id) => !loadedGyms.some((g) => g.id === id)
      );

      if (missingStaffGymIds.length > 0) {
        const { data: extraGyms } = await supabase
          .from('gyms')
          .select('id, owner_id, name, slug, created_at')
          .in('id', missingStaffGymIds);
        if (extraGyms) {
          loadedGyms = [...loadedGyms, ...(extraGyms as Gym[])];
        }
      }

      setGyms(loadedGyms);

      const targetGym =
        loadedGyms.find((g) => g.id === activeGymId) ?? loadedGyms[0] ?? null;

      if (!targetGym) {
        setMembers([]);
        setConsents([]);
        setTemplateRows([]);
        setKioskSettings(null);
        setRecentAttendance([]);
        await refreshOutboxCount();
        return;
      }

      if (targetGym.id !== activeGymId) {
        setActiveGymId(targetGym.id);
      }

      // Restore gym-scoped passphrase if saved on device
      const scopedPass =
        localStorage.getItem(gymScopedPassphraseKey(targetGym.id)) ??
        localStorage.getItem(BIO_PASSPHRASE_SESSION_KEY);
      if (scopedPass && scopedPass !== biometricPassphrase) {
        setBiometricPassphrase(scopedPass);
      }

      const [mRows, cRows, tRows, settingsRes, attendanceRes] = await Promise.all([
        fetchAllPages<Member>((from, to) =>
          supabase
            .from('members')
            .select(
              'id, member_id, first_name, last_name, phone, email, avatar_url, status, plan_id, plan_start_date, plan_expires_on, pending_amount, last_visit, gym_id, gender, deleted_at, created_at'
            )
            .eq('gym_id', targetGym.id)
            .is('deleted_at', null)
            .order('first_name', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<MemberBiometricConsent>((from, to) =>
          supabase
            .from('member_biometric_consents')
            .select('*')
            .eq('gym_id', targetGym.id)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<MemberFaceTemplateRow>((from, to) =>
          supabase
            .from('member_face_templates')
            .select('*')
            .eq('gym_id', targetGym.id)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        supabase
          .from('face_kiosk_settings')
          .select('*')
          .eq('gym_id', targetGym.id)
          .maybeSingle(),
        supabase
          .from('attendance_logs')
          .select('*')
          .eq('gym_id', targetGym.id)
          .order('created_at', { ascending: false })
          .limit(50),
      ]);

      if (settingsRes.error) throw settingsRes.error;
      if (attendanceRes.error) throw attendanceRes.error;

      const sRow = (settingsRes.data as FaceKioskSettings | null) ?? null;
      const aRows = (attendanceRes.data ?? []) as AttendanceLog[];

      setMembers(mRows);
      setConsents(cRows);
      setTemplateRows(tRows);
      setKioskSettings(sRow);
      setRecentAttendance(aRows);

      // Persist encrypted snapshot locally so offline kiosk startup works seamlessly
      await cacheGymSnapshotOffline({
        gymId: targetGym.id,
        members: mRows,
        encryptedTemplates: tRows,
        consents: cRows,
        settings: sRow,
      });

      await refreshOutboxCount(targetGym.id);
    } catch (err) {
      // Fallback to local encrypted offline cache when network is unreachable
      const fallbackGymId = activeGymId;
      if (fallbackGymId) {
        const cached = await loadCachedGymSnapshot(fallbackGymId);
        if (cached.members.length > 0 || cached.encryptedTemplates.length > 0) {
          setMembers(cached.members);
          setConsents(cached.consents);
          setTemplateRows(cached.encryptedTemplates);
          setKioskSettings(cached.settings);
          setGyms((prev) =>
            prev.length > 0
              ? prev
              : [
                  {
                    id: fallbackGymId,
                    owner_id: session.user.id,
                    name: 'Cached Gym (Offline)',
                    slug: null,
                    created_at: new Date().toISOString(),
                  },
                ]
          );
          await refreshOutboxCount(fallbackGymId);
          return;
        }
      }
      const rawErr =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err && 'message' in err
            ? String((err as { message: unknown }).message)
            : '';
      const isMissingBioTables =
        rawErr.includes('member_face_templates') ||
        rawErr.includes('member_biometric_consents') ||
        rawErr.includes('face_kiosk_settings') ||
        rawErr.includes('schema cache');
      const message = isMissingBioTables
        ? 'Biometric tables not found on this Supabase project yet. Run supabase/02_apexgym_live_integration.sql in your ApexGym Supabase SQL Editor.'
        : rawErr ||
          'Failed to load gym tables. Verify you ran 02_apexgym_live_integration.sql (or 01_standalone_test_schema.sql) in Supabase SQL Editor.';
      setDataError(message);
    } finally {
      setDataLoading(false);
    }
  }, [session, activeGymId, biometricPassphrase, setActiveGymId, refreshOutboxCount]);

  useEffect(() => {
    if (session) {
      void refreshGymData();
    } else {
      setGyms([]);
      setMembers([]);
      setConsents([]);
      setTemplateRows([]);
      setDecryptedGallery([]);
    }
  }, [session, refreshGymData]);

  // Real-time sync with ApexGym onboarding & profile updates (new members, face templates, consents, settings)
  useEffect(() => {
    const supabase = getSupabaseClient();
    if (!supabase || !session || !activeGym?.id || !isOnline) return;

    let debounceTimer: number | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        void refreshGymData();
      }, 650);
    };

    const gymFilter = `gym_id=eq.${activeGym.id}`;
    const channel = supabase
      .channel(`setmefit-kiosk-sync-${activeGym.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'member_face_templates', filter: gymFilter },
        scheduleRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'member_biometric_consents', filter: gymFilter },
        scheduleRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'members', filter: gymFilter },
        scheduleRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'face_kiosk_settings', filter: gymFilter },
        scheduleRefresh
      )
      .subscribe();

    return () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      void supabase.removeChannel(channel);
    };
  }, [session, activeGym?.id, isOnline, refreshGymData]);

  // Auto-sync offline attendance queue whenever device comes online + periodic heartbeat
  const triggerOfflineSync = useCallback(async () => {
    const res = await syncOfflineAttendanceOutbox(activeGym?.id);
    await refreshOutboxCount(activeGym?.id);
    if (res.synced > 0 && isOnline) {
      await refreshGymData();
    }
    return res;
  }, [activeGym?.id, isOnline, refreshGymData, refreshOutboxCount]);

  useEffect(() => {
    if (!isOnline || !session) return;
    void triggerOfflineSync();
    const timer = window.setInterval(() => {
      void triggerOfflineSync();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [isOnline, session, triggerOfflineSync]);

  // Decrypt active gym's encrypted templates into volatile RAM whenever passphrase or templates change
  useEffect(() => {
    let cancelled = false;
    async function decryptAll() {
      if (!activeGym || !biometricPassphrase) {
        setDecryptedGallery([]);
        setBiometricKeyUnlocked(false);
        return;
      }

      if (
        kioskSettings?.key_verification_cipher &&
        kioskSettings.key_verification_iv &&
        kioskSettings.key_verification_salt
      ) {
        const ok = await verifyKeyAgainstSentinel({
          passphrase: biometricPassphrase,
          gymId: activeGym.id,
          cipher: kioskSettings.key_verification_cipher,
          iv: kioskSettings.key_verification_iv,
          salt: kioskSettings.key_verification_salt,
        });
        if (!ok) {
          if (!cancelled) {
            setDecryptedGallery([]);
            setBiometricKeyUnlocked(false);
            setBiometricKeyError(
              'Stored biometric passphrase does not match this gym’s encryption sentinel. Please enter the correct passphrase.'
            );
          }
          return;
        }
      }

      const gallery: DecryptedMemberTemplate[] = [];
      let failedCount = 0;

      for (const row of templateRows) {
        try {
          const dec = await decryptBiometricTemplate({
            encryptedEmbedding: row.encrypted_embedding,
            encryptionIv: row.encryption_iv,
            encryptionSalt: row.encryption_salt,
            passphrase: biometricPassphrase,
            gymId: row.gym_id,
            memberId: row.member_id,
          });
          gallery.push({
            memberId: row.member_id,
            gymId: row.gym_id,
            centroid: dec.centroid,
            poses: dec.poses,
            sampleCount: row.sample_count,
            updatedAt: row.updated_at,
          });
        } catch {
          failedCount++;
        }
      }

      if (cancelled) return;

      if (templateRows.length > 0 && gallery.length === 0 && failedCount > 0) {
        setDecryptedGallery([]);
        setBiometricKeyUnlocked(false);
        setBiometricKeyError(
          'Unable to decrypt existing facial templates with this passphrase. Check the Gym Biometric Passphrase.'
        );
        return;
      }

      setDecryptedGallery(gallery);
      setBiometricKeyUnlocked(true);
      setBiometricKeyError(
        failedCount > 0
          ? `${failedCount} template(s) used an older key and could not be decrypted. Re-enroll those member(s).`
          : null
      );
    }

    void decryptAll();
    return () => {
      cancelled = true;
    };
  }, [activeGym, biometricPassphrase, templateRows, kioskSettings]);

  const unlockBiometricKey = useCallback(
    async (passphrase: string, persistOnDevice: boolean): Promise<boolean> => {
      const clean = passphrase.trim();
      if (clean.length < 6) {
        setBiometricKeyError('Biometric passphrase must be at least 6 characters.');
        return false;
      }
      if (!activeGym) {
        setBiometricKeyError('Select or create a gym first.');
        return false;
      }

      if (
        kioskSettings?.key_verification_cipher &&
        kioskSettings.key_verification_iv &&
        kioskSettings.key_verification_salt
      ) {
        try {
          const valid = await verifyKeyAgainstSentinel({
            passphrase: clean,
            gymId: activeGym.id,
            cipher: kioskSettings.key_verification_cipher,
            iv: kioskSettings.key_verification_iv,
            salt: kioskSettings.key_verification_salt,
          });
          if (!valid) {
            setBiometricKeyError('Incorrect Gym Biometric Passphrase for this gym.');
            return false;
          }
        } catch (err) {
          setBiometricKeyError(
            err instanceof Error ? err.message : 'Unable to verify biometric passphrase.'
          );
          return false;
        }
      } else if (isOnline) {
        // First time setting the gym's biometric encryption key: persist encrypted verification sentinel
        const supabase = getSupabaseClient();
        if (supabase) {
          const sentinel = await createKeyVerificationSentinel(clean, activeGym.id);
          const { data: updatedSettings, error } = await supabase
            .from('face_kiosk_settings')
            .upsert(
              {
                gym_id: activeGym.id,
                duplicate_cooldown_minutes: kioskSettings?.duplicate_cooldown_minutes ?? 180,
                prevent_same_day_duplicate: kioskSettings?.prevent_same_day_duplicate ?? true,
                match_threshold: kioskSettings?.match_threshold ?? 0.52,
                liveness_strictness: kioskSettings?.liveness_strictness ?? 'standard',
                kiosk_exit_pin_hash: kioskSettings?.kiosk_exit_pin_hash ?? null,
                key_verification_cipher: sentinel.cipher,
                key_verification_iv: sentinel.iv,
                key_verification_salt: sentinel.salt,
                key_fingerprint: sentinel.fingerprint,
                updated_at: new Date().toISOString(),
              },
              { onConflict: 'gym_id' }
            )
            .select('*')
            .single();

          if (!error && updatedSettings) {
            setKioskSettings(updatedSettings as FaceKioskSettings);
          }
        }
      }

      setBiometricPassphrase(clean);
      if (persistOnDevice) {
        localStorage.setItem(BIO_PASSPHRASE_SESSION_KEY, clean);
        localStorage.setItem(gymScopedPassphraseKey(activeGym.id), clean);
      } else {
        localStorage.removeItem(BIO_PASSPHRASE_SESSION_KEY);
        localStorage.removeItem(gymScopedPassphraseKey(activeGym.id));
      }
      setBiometricKeyError(null);
      setBiometricKeyUnlocked(true);
      return true;
    },
    [activeGym, kioskSettings, isOnline]
  );

  const lockBiometricKey = useCallback(() => {
    setBiometricPassphrase(null);
    setDecryptedGallery([]);
    setBiometricKeyUnlocked(false);
    localStorage.removeItem(BIO_PASSPHRASE_SESSION_KEY);
    if (activeGym?.id) {
      localStorage.removeItem(gymScopedPassphraseKey(activeGym.id));
    }
  }, [activeGym?.id]);

  const bootstrapDemoGym = useCallback(
    async (gymName = 'SetMeFit Demo Gym') => {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase client is not configured.');
      const { data, error } = await supabase.rpc('bootstrap_demo_gym_for_current_user', {
        p_gym_name: gymName,
      });
      if (error) throw error;
      if (typeof data === 'string') {
        setActiveGymId(data);
      }
      await refreshGymData();
    },
    [refreshGymData, setActiveGymId]
  );

  const signOut = useCallback(async () => {
    const supabase = getSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut();
    }
    lockBiometricKey();
  }, [lockBiometricKey]);

  const consentsByMemberId = useMemo(() => {
    const map = new Map<string, MemberBiometricConsent>();
    for (const c of consents) map.set(c.member_id, c);
    return map;
  }, [consents]);

  const templateRowsByMemberId = useMemo(() => {
    const map = new Map<string, MemberFaceTemplateRow>();
    for (const t of templateRows) map.set(t.member_id, t);
    return map;
  }, [templateRows]);

  const value: GymContextValue = {
    connectionConfig,
    configureConnection,
    disconnectConnection,
    session,
    user: session?.user ?? null,
    authLoading,
    signOut,
    gyms,
    activeGym,
    setActiveGymId,
    members,
    consentsByMemberId,
    templateRowsByMemberId,
    decryptedGallery,
    kioskSettings,
    recentAttendance,
    biometricKeyUnlocked,
    biometricPassphrase,
    biometricKeyError,
    unlockBiometricKey,
    lockBiometricKey,
    isOnline,
    pendingOfflineCount,
    dataLoading,
    dataError,
    refreshGymData,
    bootstrapDemoGym,
    triggerOfflineSync,
    autoStartKiosk,
    setAutoStartKiosk,
  };

  return <GymContext.Provider value={value}>{children}</GymContext.Provider>;
}

export function useGym(): GymContextValue {
  const ctx = useContext(GymContext);
  if (!ctx) {
    throw new Error('useGym must be used within a GymProvider');
  }
  return ctx;
}
