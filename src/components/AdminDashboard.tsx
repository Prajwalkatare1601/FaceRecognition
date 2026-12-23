import React, { useId, useMemo, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  CloudOff,
  LogOut,
  Maximize2,
  Plus,
  RefreshCw,
  ScanFace,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Wifi,
} from 'lucide-react';
import type { LivenessStrictness, Member, MemberStatus } from '../types/database';
import { useGym } from '../context/GymContext';
import { getSupabaseClient } from '../lib/supabase';
import { hashPinCode } from '../lib/crypto';
import { BiometricVaultBar } from './BiometricVaultBar';
import { FaceEnrollmentModal } from './FaceEnrollmentModal';

interface AdminDashboardProps {
  onLaunchKiosk: () => void;
}

export function AdminDashboard({ onLaunchKiosk }: AdminDashboardProps): React.JSX.Element {
  const {
    gyms,
    activeGym,
    setActiveGymId,
    members,
    consentsByMemberId,
    templateRowsByMemberId,
    kioskSettings,
    recentAttendance,
    biometricKeyUnlocked,
    isOnline,
    pendingOfflineCount,
    dataLoading,
    dataError,
    refreshGymData,
    bootstrapDemoGym,
    triggerOfflineSync,
    signOut,
    autoStartKiosk,
    setAutoStartKiosk,
  } = useGym();

  const [activeTab, setActiveTab] = useState<'members' | 'attendance' | 'settings'>('members');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [filterMode, setFilterMode] = useState<
    'all' | 'enrolled' | 'unenrolled' | 'active' | 'expired'
  >('all');

  const [enrollingMember, setEnrollingMember] = useState<Member | null>(null);
  const [deletingMember, setDeletingMember] = useState<Member | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);
  const addMemberDialogRef = useRef<HTMLDialogElement | null>(null);

  const [demoGymName, setDemoGymName] = useState<string>('SetMeFit Demo Gym');
  const [bootstrapping, setBootstrapping] = useState<boolean>(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Add member modal state
  const [newFirstName, setNewFirstName] = useState<string>('');
  const [newLastName, setNewLastName] = useState<string>('');
  const [newPhone, setNewPhone] = useState<string>('');
  const [newStatus, setNewStatus] = useState<MemberStatus>('active');
  const [newExpiry, setNewExpiry] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return d.toISOString().slice(0, 10);
  });
  const [addingMember, setAddingMember] = useState<boolean>(false);

  // Settings form state
  const [thresholdInput, setThresholdInput] = useState<number>(
    kioskSettings?.match_threshold ?? 0.52
  );
  const [strictnessInput, setStrictnessInput] = useState<LivenessStrictness>(
    kioskSettings?.liveness_strictness ?? 'standard'
  );
  const [sameDayDupInput, setSameDayDupInput] = useState<boolean>(
    kioskSettings?.prevent_same_day_duplicate ?? true
  );
  const [cooldownInput, setCooldownInput] = useState<number>(
    kioskSettings?.duplicate_cooldown_minutes ?? 180
  );
  const [exitPinInput, setExitPinInput] = useState<string>('');
  const [savingSettings, setSavingSettings] = useState<boolean>(false);

  React.useEffect(() => {
    if (kioskSettings) {
      setThresholdInput(Number(kioskSettings.match_threshold));
      setStrictnessInput(kioskSettings.liveness_strictness);
      setSameDayDupInput(kioskSettings.prevent_same_day_duplicate);
      setCooldownInput(kioskSettings.duplicate_cooldown_minutes);
    }
  }, [kioskSettings]);

  const searchId = useId();
  const tableCaptionId = useId();
  const attendanceCaptionId = useId();
  const deleteTitleId = useId();
  const addMemberTitleId = useId();

  const enrolledCount = templateRowsByMemberId.size;

  const filteredMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return members.filter((m) => {
      const hasTemplate = templateRowsByMemberId.has(m.id);
      if (filterMode === 'enrolled' && !hasTemplate) return false;
      if (filterMode === 'unenrolled' && hasTemplate) return false;
      if (filterMode === 'active' && m.status !== 'active' && m.status !== 'trial') return false;
      if (filterMode === 'expired' && m.status !== 'expired' && m.status !== 'frozen') return false;

      if (!q) return true;
      const full = `${m.first_name} ${m.last_name ?? ''}`.toLowerCase();
      return (
        full.includes(q) ||
        String(m.member_id).includes(q) ||
        (m.phone ?? '').toLowerCase().includes(q)
      );
    });
  }, [members, searchQuery, filterMode, templateRowsByMemberId]);

  const handleBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    setBootstrapping(true);
    setActionNotice(null);
    try {
      await bootstrapDemoGym(demoGymName);
      setActionNotice('Initialized test gym with 12 sample members (10 active/trial, 1 expired, 1 frozen).');
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : 'Failed to bootstrap demo gym.');
    } finally {
      setBootstrapping(false);
    }
  };

  const openDeleteDialog = (m: Member) => {
    setDeletingMember(m);
    window.setTimeout(() => {
      deleteDialogRef.current?.showModal();
    }, 0);
  };

  const handleConfirmDeleteTemplate = async () => {
    if (!deletingMember || !activeGym) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;

    try {
      const { error } = await supabase
        .from('member_face_templates')
        .delete()
        .eq('gym_id', activeGym.id)
        .eq('member_id', deletingMember.id);
      if (error) throw error;

      await supabase
        .from('member_biometric_consents')
        .update({
          consent_granted: false,
          consent_method: 'revoked',
          revoked_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('gym_id', activeGym.id)
        .eq('member_id', deletingMember.id);

      deleteDialogRef.current?.close();
      setDeletingMember(null);
      await refreshGymData();
      setActionNotice('Biometric template deleted and consent revoked.');
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : 'Failed to delete biometric template.');
    }
  };

  const handleQuickStatusChange = async (member: Member, nextStatus: MemberStatus) => {
    if (!activeGym) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;

    const today = new Date();
    let nextExpiry = member.plan_expires_on;
    if (nextStatus === 'expired') {
      const past = new Date(today);
      past.setDate(past.getDate() - 5);
      nextExpiry = past.toISOString().slice(0, 10);
    } else if (
      (nextStatus === 'active' || nextStatus === 'trial') &&
      (!nextExpiry || nextExpiry < today.toISOString().slice(0, 10))
    ) {
      const future = new Date(today);
      future.setDate(future.getDate() + 30);
      nextExpiry = future.toISOString().slice(0, 10);
    }

    const { error } = await supabase
      .from('members')
      .update({ status: nextStatus, plan_expires_on: nextExpiry })
      .eq('id', member.id)
      .eq('gym_id', activeGym.id);

    if (!error) {
      await refreshGymData();
    }
  };

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGym) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;

    setAddingMember(true);
    try {
      const { error } = await supabase.from('members').insert({
        gym_id: activeGym.id,
        first_name: newFirstName.trim(),
        last_name: newLastName.trim(),
        phone: newPhone.trim() || null,
        status: newStatus,
        plan_expires_on: newExpiry || null,
      });
      if (error) throw error;
      setNewFirstName('');
      setNewLastName('');
      setNewPhone('');
      addMemberDialogRef.current?.close();
      await refreshGymData();
      setActionNotice('Member added to gym directory.');
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : 'Failed to create member.');
    } finally {
      setAddingMember(false);
    }
  };

  const handleSaveKioskSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGym) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;

    if (exitPinInput.trim() && !/^\d{4,8}$/.test(exitPinInput.trim())) {
      setActionNotice('Kiosk Exit PIN must be 4 to 8 numeric digits.');
      return;
    }

    setSavingSettings(true);
    try {
      const exitPinHash = exitPinInput.trim()
        ? await hashPinCode(exitPinInput.trim(), `kiosk-exit:${activeGym.id}`)
        : kioskSettings?.kiosk_exit_pin_hash ?? null;

      const { error } = await supabase.from('face_kiosk_settings').upsert(
        {
          gym_id: activeGym.id,
          match_threshold: thresholdInput,
          liveness_strictness: strictnessInput,
          prevent_same_day_duplicate: sameDayDupInput,
          duplicate_cooldown_minutes: cooldownInput,
          kiosk_exit_pin_hash: exitPinHash,
          key_verification_cipher: kioskSettings?.key_verification_cipher ?? null,
          key_verification_iv: kioskSettings?.key_verification_iv ?? null,
          key_verification_salt: kioskSettings?.key_verification_salt ?? null,
          key_fingerprint: kioskSettings?.key_fingerprint ?? null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'gym_id' }
      );
      if (error) throw error;

      setExitPinInput('');
      await refreshGymData();
      setActionNotice('Kiosk recognition, liveness, and security settings saved.');
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : 'Failed to save kiosk settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <div className="admin-layout">
      <header className="admin-topbar">
        <div className="topbar-brand">
          <div className="brand-icon">
            <ScanFace size={22} aria-hidden="true" />
          </div>
          <div>
            <span className="brand-title">SetMeFit Face</span>
            <span className="brand-tag">AI Biometric Attendance Console</span>
          </div>
        </div>

        <div className="topbar-controls">
          {gyms.length > 1 && activeGym && (
            <label className="gym-switcher">
              <span className="visually-hidden">Select active gym</span>
              <select
                value={activeGym.id}
                onChange={(e) => setActiveGymId(e.target.value)}
                aria-label="Active gym"
              >
                {gyms.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <span
            className={`network-pill ${isOnline ? 'online' : 'offline'}`}
            role="status"
          >
            {isOnline ? <Wifi size={14} aria-hidden="true" /> : <CloudOff size={14} aria-hidden="true" />}
            {isOnline ? 'Online' : 'Offline Mode'}
            {pendingOfflineCount > 0 && ` (${pendingOfflineCount} queued)`}
          </span>

          <button
            type="button"
            className="btn btn-primary"
            disabled={!activeGym || !biometricKeyUnlocked}
            title={
              !biometricKeyUnlocked
                ? 'Unlock the Biometric Vault below before launching Kiosk Scanner'
                : 'Launch full-screen Android front-camera attendance scanner'
            }
            onClick={onLaunchKiosk}
          >
            <Maximize2 size={16} aria-hidden="true" />
            Launch Kiosk Scanner
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void signOut()}
          >
            <LogOut size={16} aria-hidden="true" />
            Sign Out
          </button>
        </div>
      </header>

      <main className="admin-main">
        {dataError && (
          <div className="alert-banner alert-danger" role="alert">
            <strong>Database Error:</strong> {dataError}
          </div>
        )}

        {actionNotice && (
          <div className="alert-banner alert-info" role="status" aria-live="polite">
            <span>{actionNotice}</span>
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={() => setActionNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {!dataLoading && gyms.length === 0 ? (
          <section className="bootstrap-card">
            <Sparkles size={30} className="icon-emerald" aria-hidden="true" />
            <h1>Initialize Your Test Gym &amp; 12 Sample Members</h1>
            <p className="muted-copy">
              Your test Supabase database has 0 gyms for this account. Click below to automatically
              create a test gym with 3 membership plans and 12 sample member profiles (10
              Active/Trial ready for Milestone 1 facial enrollment, plus 1 Expired and 1 Frozen
              member to test expired-membership blocking).
            </p>
            <form className="bootstrap-form" onSubmit={handleBootstrap}>
              <label htmlFor="demo-gym-name" className="visually-hidden">
                Test Gym Name
              </label>
              <input
                id="demo-gym-name"
                name="gym_name"
                type="text"
                required
                value={demoGymName}
                onChange={(e) => setDemoGymName(e.target.value)}
              />
              <button type="submit" className="btn btn-primary" disabled={bootstrapping}>
                <Sparkles size={17} aria-hidden="true" />
                {bootstrapping ? 'Creating Gym…' : 'Create Test Gym & 12 Members'}
              </button>
            </form>
          </section>
        ) : (
          <>
            <BiometricVaultBar />

            {activeGym && (
              <section className="metrics-grid" aria-label="Gym Biometric Summary">
                <div className="metric-card">
                  <span className="metric-label">Active Gym</span>
                  <strong className="metric-value">{activeGym.name}</strong>
                  <span className="metric-sub">{members.length} total members</span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Milestone 1 Enrollment</span>
                  <strong className="metric-value">
                    {enrolledCount} <span className="metric-unit">/ 10 target</span>
                  </strong>
                  <span className="metric-sub">
                    {enrolledCount >= 10
                      ? 'Milestone 1 target reached!'
                      : `Enroll ${Math.max(0, 10 - enrolledCount)} more face(s)`}
                  </span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Today’s Check-Ins</span>
                  <strong className="metric-value">
                    {
                      recentAttendance.filter(
                        (a) => a.date === new Date().toISOString().slice(0, 10)
                      ).length
                    }
                  </strong>
                  <span className="metric-sub">
                    {pendingOfflineCount > 0
                      ? `${pendingOfflineCount} offline check-in(s) pending sync`
                      : 'All check-ins synced with Supabase'}
                  </span>
                </div>
              </section>
            )}

            <nav className="panel-tabs" aria-label="Admin sections">
              <button
                type="button"
                className={activeTab === 'members' ? 'panel-tab active' : 'panel-tab'}
                onClick={() => setActiveTab('members')}
              >
                <Users size={17} aria-hidden="true" />
                Members &amp; Face Templates ({members.length})
              </button>
              <button
                type="button"
                className={activeTab === 'attendance' ? 'panel-tab active' : 'panel-tab'}
                onClick={() => setActiveTab('attendance')}
              >
                <CheckCircle2 size={17} aria-hidden="true" />
                Attendance Logs ({recentAttendance.length})
              </button>
              <button
                type="button"
                className={activeTab === 'settings' ? 'panel-tab active' : 'panel-tab'}
                onClick={() => setActiveTab('settings')}
              >
                <Settings size={17} aria-hidden="true" />
                Kiosk &amp; Liveness Settings
              </button>
            </nav>

            {activeTab === 'members' && (
              <section className="panel-card">
                <div className="toolbar">
                  <search className="search-box">
                    <form onSubmit={(e) => e.preventDefault()}>
                      <label htmlFor={searchId} className="visually-hidden">
                        Search members by name, ID, or phone
                      </label>
                      <input
                        id={searchId}
                        name="q"
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search member name, #ID, or phone…"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    </form>
                  </search>

                  <div className="filter-pills" role="group" aria-label="Filter members">
                    {(
                      [
                        ['all', 'All'],
                        ['enrolled', 'Enrolled'],
                        ['unenrolled', 'Not Enrolled'],
                        ['active', 'Active / Trial'],
                        ['expired', 'Expired / Frozen'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={filterMode === key ? 'pill-btn active' : 'pill-btn'}
                        onClick={() => setFilterMode(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="toolbar-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => addMemberDialogRef.current?.showModal()}
                    >
                      <Plus size={16} aria-hidden="true" />
                      Add Member
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void refreshGymData()}
                    >
                      <RefreshCw size={15} aria-hidden="true" />
                      Refresh
                    </button>
                  </div>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={tableCaptionId}
                  className="table-wrapper"
                >
                  <table
                    className="responsive-data-table"
                    style={
                      {
                        '--label-2': '"Membership"',
                        '--label-3': '"Biometric Status"',
                        '--label-4': '"Last Visit"',
                        '--label-5': '"Actions"',
                      } as React.CSSProperties
                    }
                  >
                    <caption id={tableCaptionId} className="visually-hidden">
                      Gym members and facial biometric enrollment directory
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Member</th>
                        <th scope="col">Membership</th>
                        <th scope="col">Biometric Status</th>
                        <th scope="col">Last Visit</th>
                        <th scope="col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMembers.map((m) => {
                        const fullName = `${m.first_name} ${m.last_name ?? ''}`.trim();
                        const tpl = templateRowsByMemberId.get(m.id);
                        const consent = consentsByMemberId.get(m.id);
                        const initials = `${m.first_name[0] ?? ''}${m.last_name?.[0] ?? ''}`.toUpperCase();

                        return (
                          <tr key={m.id}>
                            <th scope="row">
                              <div className="member-cell">
                                {m.avatar_url ? (
                                  <img
                                    src={m.avatar_url}
                                    alt={fullName}
                                    className="avatar-circle"
                                  />
                                ) : (
                                  <div className="avatar-circle avatar-initials" aria-hidden="true">
                                    {initials}
                                  </div>
                                )}
                                <div>
                                  <div className="member-name">{fullName}</div>
                                  <div className="member-meta">
                                    #{m.member_id} {m.phone ? `• ${m.phone}` : ''}
                                  </div>
                                </div>
                              </div>
                            </th>
                            <td>
                              <div className="status-cell">
                                <select
                                  aria-label={`Change membership status for ${fullName}`}
                                  className={`status-select status-${m.status}`}
                                  value={m.status}
                                  onChange={(e) =>
                                    void handleQuickStatusChange(
                                      m,
                                      e.target.value as MemberStatus
                                    )
                                  }
                                >
                                  <option value="active">Active</option>
                                  <option value="trial">Trial</option>
                                  <option value="expired">Expired</option>
                                  <option value="frozen">Frozen</option>
                                </select>
                                {m.plan_expires_on && (
                                  <span className="expiry-meta">Exp: {m.plan_expires_on}</span>
                                )}
                              </div>
                            </td>
                            <td>
                              {tpl ? (
                                <span className="bio-badge bio-enrolled">
                                  <ShieldCheck size={14} aria-hidden="true" />
                                  AES-256 Enrolled ({tpl.sample_count} poses)
                                </span>
                              ) : consent?.alternative_pin_hash ? (
                                <span className="bio-badge bio-pin">PIN Fallback Only</span>
                              ) : (
                                <span className="bio-badge bio-none">Not Enrolled</span>
                              )}
                            </td>
                            <td>
                              {m.last_visit
                                ? new Date(m.last_visit).toLocaleString([], {
                                    month: 'short',
                                    day: 'numeric',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : '—'}
                            </td>
                            <td>
                              <div className="row-actions">
                                <button
                                  type="button"
                                  className={
                                    tpl ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'
                                  }
                                  disabled={!biometricKeyUnlocked}
                                  onClick={() => setEnrollingMember(m)}
                                >
                                  <Camera size={14} aria-hidden="true" />
                                  {tpl ? 'Update Face' : 'Enroll Face'}
                                </button>
                                {tpl && (
                                  <button
                                    type="button"
                                    className="btn btn-danger-ghost btn-sm"
                                    aria-label={`Delete facial template for ${fullName}`}
                                    onClick={() => openDeleteDialog(m)}
                                  >
                                    <Trash2 size={15} aria-hidden="true" />
                                    Delete
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {activeTab === 'attendance' && (
              <section className="panel-card">
                <div className="toolbar">
                  <div>
                    <h2>Verified Attendance Logs</h2>
                    <p className="muted-copy">
                      Writes directly to <code>public.attendance_logs</code> and updates{' '}
                      <code>public.members.last_visit</code>.
                    </p>
                  </div>
                  <div className="toolbar-actions">
                    {pendingOfflineCount > 0 && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!isOnline}
                        onClick={() => void triggerOfflineSync()}
                      >
                        <RefreshCw size={15} aria-hidden="true" />
                        Sync {pendingOfflineCount} Queued Offline Event(s)
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void refreshGymData()}
                    >
                      <RefreshCw size={15} aria-hidden="true" />
                      Refresh
                    </button>
                  </div>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={attendanceCaptionId}
                  className="table-wrapper"
                >
                  <table
                    className="responsive-data-table"
                    style={
                      {
                        '--label-2': '"Date & Time"',
                        '--label-3': '"Method"',
                        '--label-4': '"AI Confidence & Liveness"',
                      } as React.CSSProperties
                    }
                  >
                    <caption id={attendanceCaptionId} className="visually-hidden">
                      Recent gym member attendance check-in records
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Member</th>
                        <th scope="col">Date &amp; Check-In</th>
                        <th scope="col">Method</th>
                        <th scope="col">AI Confidence &amp; Liveness</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentAttendance.length === 0 ? (
                        <tr>
                          <th scope="row">No check-ins recorded yet</th>
                          <td>Launch Kiosk Scanner to test live check-ins</td>
                          <td>—</td>
                          <td>—</td>
                        </tr>
                      ) : (
                        recentAttendance.map((log) => (
                          <tr key={log.id}>
                            <th scope="row">{log.person_name ?? log.person_id}</th>
                            <td>
                              {log.date} at <strong>{log.check_in}</strong>
                            </td>
                            <td>
                              <span className="bio-badge bio-enrolled">
                                {log.verification_method === 'member_pin'
                                  ? 'Member ID / PIN'
                                  : log.verification_method === 'manual'
                                    ? 'Manual'
                                    : 'On-Device Face AI'}
                              </span>
                            </td>
                            <td>
                              {log.confidence_score
                                ? `Match ${(Number(log.confidence_score) * 100).toFixed(1)}% • Liveness ${(Number(log.liveness_score ?? 0.9) * 100).toFixed(0)}%`
                                : 'PIN Verified'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {activeTab === 'settings' && (
              <section className="panel-card">
                <h2>Kiosk Recognition, Anti-Spoofing &amp; Lock Settings</h2>
                <form className="settings-form" onSubmit={handleSaveKioskSettings}>
                  <div className="form-grid-2">
                    <div className="field">
                      <label htmlFor="match-threshold">
                        ArcFace Cosine Match Threshold ({thresholdInput.toFixed(2)})
                      </label>
                      <input
                        id="match-threshold"
                        name="match_threshold"
                        type="range"
                        min={0.44}
                        max={0.68}
                        step={0.01}
                        value={thresholdInput}
                        onChange={(e) => setThresholdInput(Number(e.target.value))}
                      />
                      <span className="field-hint">
                        0.52 (Recommended) balances instant walk-up recognition with high false-accept
                        rejection. Increase toward 0.60 for stricter matching.
                      </span>
                    </div>

                    <div className="field">
                      <label htmlFor="cooldown-mins">
                        Duplicate Check-In Cooldown (minutes)
                      </label>
                      <input
                        id="cooldown-mins"
                        name="duplicate_cooldown_minutes"
                        type="text"
                        inputMode="numeric"
                        value={String(cooldownInput)}
                        onChange={(e) =>
                          setCooldownInput(
                            Math.max(1, Math.min(1440, Number(e.target.value.replace(/\D/g, '')) || 60))
                          )
                        }
                      />
                      <span className="field-hint">
                        Minimum minutes before allowing a second check-in if same-day block is off.
                      </span>
                    </div>
                  </div>

                  <fieldset className="form-fieldset">
                    <legend>Liveness Anti-Spoofing Mode (Photo / Video Replay Defense)</legend>
                    <div className="radio-group">
                      <div className="checkbox-inline">
                        <input
                          id="live-standard"
                          type="radio"
                          name="liveness_strictness"
                          value="standard"
                          checked={strictnessInput === 'standard'}
                          onChange={() => setStrictnessInput('standard')}
                        />
                        <label htmlFor="live-standard">
                          <strong>Standard Walk-Up (Recommended):</strong> Combines 3D nose-to-cheek
                          depth ratio, screen-glare texture filter, and natural micro-expression /
                          parallax motion (~0.6s hands-free check-in; blocks static photos).
                        </label>
                      </div>
                      <div className="checkbox-inline">
                        <input
                          id="live-strict"
                          type="radio"
                          name="liveness_strictness"
                          value="strict"
                          checked={strictnessInput === 'strict'}
                          onChange={() => setStrictnessInput('strict')}
                        />
                        <label htmlFor="live-strict">
                          <strong>Strict Blink / 3D Turn Verified:</strong> Requires an explicit natural
                          eye blink or 9&deg;+ 3D head turn before recording attendance.
                        </label>
                      </div>
                    </div>
                  </fieldset>

                  <div className="checkbox-inline">
                    <input
                      id="prevent-same-day"
                      name="prevent_same_day"
                      type="checkbox"
                      checked={sameDayDupInput}
                      onChange={(e) => setSameDayDupInput(e.target.checked)}
                    />
                    <label htmlFor="prevent-same-day">
                      Prevent multiple check-ins by the same member on the same calendar date
                    </label>
                  </div>

                  <div className="checkbox-inline">
                    <input
                      id="auto-start-kiosk"
                      name="auto_start_kiosk"
                      type="checkbox"
                      checked={autoStartKiosk}
                      onChange={(e) => setAutoStartKiosk(e.target.checked)}
                    />
                    <label htmlFor="auto-start-kiosk">
                      <strong>Android Dedicated Kiosk Startup:</strong> Automatically boot straight
                      into Full-Screen Front-Camera Kiosk Scanner whenever the app opens
                    </label>
                  </div>

                  <div className="field">
                    <label htmlFor="kiosk-exit-pin">
                      {kioskSettings?.kiosk_exit_pin_hash
                        ? 'Update Kiosk Exit Admin PIN (4–8 digits, leave blank to keep current)'
                        : 'Set Kiosk Exit Admin PIN (4–8 digits to lock Kiosk screen)'}
                    </label>
                    <input
                      id="kiosk-exit-pin"
                      name="kiosk_exit_pin"
                      type="text"
                      inputMode="numeric"
                      pattern="\d{4,8}"
                      maxLength={8}
                      value={exitPinInput}
                      onChange={(e) => setExitPinInput(e.target.value.replace(/\D/g, ''))}
                      placeholder="e.g. 2580"
                      autoComplete="off"
                    />
                    <span className="field-hint">
                      Required to exit Full-Screen Kiosk Mode back to this Admin Console on the
                      mounted Android phone.
                    </span>
                  </div>

                  <button type="submit" className="btn btn-primary" disabled={savingSettings}>
                    {savingSettings ? 'Saving Settings…' : 'Save Kiosk & Security Settings'}
                  </button>
                </form>
              </section>
            )}
          </>
        )}
      </main>

      {/* Biometric Face Enrollment Modal */}
      <FaceEnrollmentModal
        member={enrollingMember}
        onClose={() => setEnrollingMember(null)}
        onCompleted={async () => {
          await refreshGymData();
          setActionNotice('Encrypted AES-256-GCM biometric template saved.');
        }}
      />

      {/* Native Delete Biometric Template Confirmation Dialog */}
      <dialog ref={deleteDialogRef} className="app-dialog" aria-labelledby={deleteTitleId}>
        <h1 id={deleteTitleId}>Delete Biometric Template?</h1>
        <p className="muted-copy">
          This will permanently delete the encrypted facial template for{' '}
          <strong>
            {deletingMember
              ? `${deletingMember.first_name} ${deletingMember.last_name ?? ''}`.trim()
              : ''}
          </strong>{' '}
          from Supabase and local device storage, and mark biometric consent as revoked.
        </p>
        <form method="dialog" className="dialog-footer">
          <button
            value="cancel"
            autoFocus
            className="btn btn-secondary"
            onClick={() => {
              deleteDialogRef.current?.close();
              setDeletingMember(null);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => void handleConfirmDeleteTemplate()}
          >
            Delete Template
          </button>
        </form>
      </dialog>

      {/* Native Add New Member Dialog */}
      <dialog ref={addMemberDialogRef} className="app-dialog" aria-labelledby={addMemberTitleId}>
        <h1 id={addMemberTitleId}>Add Gym Member</h1>
        <form onSubmit={handleCreateMember} className="dialog-body">
          <div className="form-grid-2">
            <div className="field">
              <label htmlFor="new-fn">
                First Name <span aria-hidden="true">*</span>
              </label>
              <input
                id="new-fn"
                name="first_name"
                type="text"
                required
                value={newFirstName}
                onChange={(e) => setNewFirstName(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="new-ln">Last Name</label>
              <input
                id="new-ln"
                name="last_name"
                type="text"
                value={newLastName}
                onChange={(e) => setNewLastName(e.target.value)}
              />
            </div>
          </div>

          <div className="form-grid-2">
            <div className="field">
              <label htmlFor="new-phone">Phone Number</label>
              <input
                id="new-phone"
                name="phone"
                type="tel"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                autoComplete="tel"
              />
            </div>
            <div className="field">
              <label htmlFor="new-status">Membership Status</label>
              <select
                id="new-status"
                name="status"
                value={newStatus}
                onChange={(e) => setNewStatus(e.target.value as MemberStatus)}
              >
                <option value="active">Active</option>
                <option value="trial">Trial</option>
                <option value="expired">Expired</option>
                <option value="frozen">Frozen</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="new-exp">Plan Expires On</label>
            <input
              id="new-exp"
              name="plan_expires_on"
              type="date"
              value={newExpiry}
              onChange={(e) => setNewExpiry(e.target.value)}
            />
          </div>

          <div className="dialog-footer">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => addMemberDialogRef.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={addingMember}>
              {addingMember ? 'Adding…' : 'Save Member'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
