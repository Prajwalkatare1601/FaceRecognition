import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { StatusBar } from '@capacitor/status-bar';
import {
  AlertTriangle,
  CameraOff,
  CheckCircle2,
  CloudOff,
  KeyRound,
  Lock,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  UserX,
  Wifi,
} from 'lucide-react';
import type { Member } from '../types/database';
import { GymLogo } from './BrandLogo';
import { useGym } from '../context/GymContext';
import {
  requestScreenWakeLock,
  startFrontCameraStream,
  stopCameraStream,
} from '../lib/camera';
import {
  initFaceEngine,
  matchEmbeddingAgainstGallery,
  processVideoFrame,
} from '../lib/faceEngine';
import { LivenessTracker } from '../lib/liveness';
import { validateAndRecordAttendance } from '../lib/offlineStore';
import { playKioskFeedbackSound } from '../lib/sound';

interface KioskScannerProps {
  onExitKiosk: () => void;
}

interface RecognitionBannerState {
  kind: 'checked_in' | 'checked_out' | 'queued_offline' | 'duplicate' | 'expired' | 'frozen' | 'unrecognized';
  member: Member | null;
  title: string;
  subtitle: string;
  checkInTime?: string;
  similarity?: number;
  livenessScore?: number;
  expiresAtMs: number;
}

export function KioskScanner({ onExitKiosk }: KioskScannerProps): React.JSX.Element {
  const {
    activeGym,
    gymLogoUrl,
    members,
    decryptedGallery,
    kioskSettings,
    isOnline,
    pendingOfflineCount,
    triggerOfflineSync,
  } = useGym();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const livenessRef = useRef<LivenessTracker>(new LivenessTracker());

  // Recent per-member suppression map so standing in front of kiosk for 7s doesn't re-pop card repeatedly
  const recentDisplayCooldownRef = useRef<Map<string, number>>(new Map());
  const lastUnrecognizedAlertAtRef = useRef<number>(0);

  const exitDialogRef = useRef<HTMLDialogElement | null>(null);
  const altCheckInDialogRef = useRef<HTMLDialogElement | null>(null);

  const [engineLoadingText, setEngineLoadingText] = useState<string>(
    'Starting On-Device AI Scanner…'
  );
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [hudHint, setHudHint] = useState<string>('Ready — walk up and look at the camera');
  const [livenessBadge, setLivenessBadge] = useState<{ passed: boolean; score: number }>({
    passed: false,
    score: 0,
  });
  const [fpsText, setFpsText] = useState<string>('');
  const [banner, setBanner] = useState<RecognitionBannerState | null>(null);
  const [clockText, setClockText] = useState<string>(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  );

  // Alternative check-in modal state
  const [altMemberNumber, setAltMemberNumber] = useState<string>('');
  const [altSecret, setAltSecret] = useState<string>('');
  const [altError, setAltError] = useState<string | null>(null);
  const [altSubmitting, setAltSubmitting] = useState<boolean>(false);

  // Kiosk exit lock state
  const [exitPin, setExitPin] = useState<string>('');
  const [exitError, setExitError] = useState<string | null>(null);

  const exitTitleId = useId();
  const altTitleId = useId();

  const membersById = useMemo(() => {
    const map = new Map<string, Member>();
    for (const m of members) map.set(m.id, m);
    return map;
  }, [members]);

  // Live clock update
  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    }, 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // Auto-dismiss recognition result banner after timeout
  useEffect(() => {
    if (!banner) return;
    const remaining = Math.max(300, banner.expiresAtMs - Date.now());
    const t = window.setTimeout(() => {
      setBanner(null);
    }, remaining);
    return () => window.clearTimeout(t);
  }, [banner]);

  // Full-screen Android Kiosk immersion + WakeLock + Back button lock
  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      void StatusBar.hide().catch(() => {});
    } else if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      void document.documentElement.requestFullscreen().catch(() => {});
    }

    void requestScreenWakeLock().then((wl) => {
      wakeLockRef.current = wl;
    });

    const backSubPromise = CapApp.addListener('backButton', () => {
      // Intercept Android hardware back gesture in Kiosk Mode -> prompt for Kiosk Exit PIN
      if (!exitDialogRef.current?.open) {
        setExitPin('');
        setExitError(null);
        exitDialogRef.current?.showModal();
      }
    });

    return () => {
      void backSubPromise.then((h) => h.remove());
      void wakeLockRef.current?.release().catch(() => {});
      if (Capacitor.isNativePlatform()) {
        void StatusBar.show().catch(() => {});
      } else if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  const bootCameraAndEngine = useCallback(async () => {
    setCameraError(null);
    setEngineLoadingText('Starting camera & on-device AI…');
    try {
      stopCameraStream(streamRef.current);

      const camPromise = startFrontCameraStream().then(async (cam) => {
        if (!cam.stream) {
          setCameraError(cam.errorMessage ?? 'Front camera unavailable.');
          return cam;
        }
        streamRef.current = cam.stream;
        if (videoRef.current) {
          videoRef.current.srcObject = cam.stream;
          await videoRef.current.play().catch(() => {});
        }
        return cam;
      });

      const enginePromise = initFaceEngine((stage) => setEngineLoadingText(stage));

      const [cam] = await Promise.all([camPromise, enginePromise]);
      setEngineLoadingText('');
      if (cam.stream) {
        setHudHint('Ready — walk up and look at the camera');
      }
    } catch (err) {
      setEngineLoadingText('');
      setCameraError(
        err instanceof Error ? err.message : 'Unable to start ML recognition engine.'
      );
    }
  }, []);

  // Boot camera automatically on startup and recover automatically when app returns to foreground
  useEffect(() => {
    void bootCameraAndEngine();

    const appStateSub = CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        void requestScreenWakeLock().then((wl) => {
          wakeLockRef.current = wl;
        });
        const track = streamRef.current?.getVideoTracks()[0];
        if (!track || track.readyState === 'ended') {
          void bootCameraAndEngine();
        }
      }
    });

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        const track = streamRef.current?.getVideoTracks()[0];
        if (!track || track.readyState === 'ended') {
          void bootCameraAndEngine();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      void appStateSub.then((h) => h.remove());
      document.removeEventListener('visibilitychange', onVisibility);
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
  }, [bootCameraAndEngine]);

  // Continuous Real-Time On-Device Face Detection, Liveness & Recognition Loop
  useEffect(() => {
    if (cameraError || engineLoadingText || !activeGym) return;

    let active = true;
    let rafId = 0;
    let lastLandmarkMs = 0;
    let lastEmbeddingMs = 0;
    let processingInFlight = false;

    let candidateMemberId: string | null = null;
    let candidateStreak = 0;
    let unknownLiveStreak = 0;

    const threshold = Number(kioskSettings?.match_threshold ?? 0.52);
    const strictness = kioskSettings?.liveness_strictness ?? 'standard';

    const drawOverlay = (
      video: HTMLVideoElement,
      box: { x: number; y: number; width: number; height: number } | null,
      livePassed: boolean
    ) => {
      const canvas = overlayCanvasRef.current;
      if (!canvas) return;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;
      if (canvas.width !== vw || canvas.height !== vh) {
        canvas.width = vw;
        canvas.height = vh;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, vw, vh);
      if (!box) return;

      // Mirror X coordinate on overlay canvas to align with CSS-mirrored front-camera preview
      const mirroredX = vw - (box.x + box.width);
      const pad = box.width * 0.08;
      const rx = Math.max(8, mirroredX - pad);
      const ry = Math.max(8, box.y - pad);
      const rw = Math.min(vw - rx - 8, box.width + pad * 2);
      const rh = Math.min(vh - ry - 8, box.height + pad * 2);
      const corner = Math.min(34, rw * 0.22);

      ctx.strokeStyle = livePassed ? '#10b981' : '#38bdf8';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';

      // Corner brackets
      ctx.beginPath();
      // Top-left
      ctx.moveTo(rx, ry + corner);
      ctx.lineTo(rx, ry);
      ctx.lineTo(rx + corner, ry);
      // Top-right
      ctx.moveTo(rx + rw - corner, ry);
      ctx.lineTo(rx + rw, ry);
      ctx.lineTo(rx + rw, ry + corner);
      // Bottom-right
      ctx.moveTo(rx + rw, ry + rh - corner);
      ctx.lineTo(rx + rw, ry + rh);
      ctx.lineTo(rx + rw - corner, ry + rh);
      // Bottom-left
      ctx.moveTo(rx + corner, ry + rh);
      ctx.lineTo(rx, ry + rh);
      ctx.lineTo(rx, ry + rh - corner);
      ctx.stroke();
    };

    const loop = async () => {
      if (!active) return;
      const now = performance.now();
      const video = videoRef.current;

      // Pause heavy embedding inference while an modal dialog is open
      const dialogOpen =
        Boolean(exitDialogRef.current?.open) || Boolean(altCheckInDialogRef.current?.open);

      if (
        video &&
        video.readyState >= 2 &&
        !processingInFlight &&
        !dialogOpen &&
        now - lastLandmarkMs >= 55
      ) {
        processingInFlight = true;
        lastLandmarkMs = now;
        const shouldExtractEmbedding = now - lastEmbeddingMs >= 210;

        try {
          const out = await processVideoFrame(video, shouldExtractEmbedding);
          if (!active) return;

          if (shouldExtractEmbedding) {
            lastEmbeddingMs = now;
            setFpsText(`${Math.round(out.inferenceMs)} ms on-device`);
          }

          if (!out.faceDetected || !out.landmarks || !out.poseAndQuality) {
            livenessRef.current.reset();
            candidateMemberId = null;
            candidateStreak = 0;
            unknownLiveStreak = 0;
            setLivenessBadge({ passed: false, score: 0 });
            setHudHint(
              decryptedGallery.length === 0
                ? 'No facial templates enrolled yet — enroll members in Admin first'
                : 'Ready — walk up and look at the camera'
            );
            drawOverlay(video, null, false);
          } else if (out.multipleFaces) {
            candidateMemberId = null;
            candidateStreak = 0;
            setHudHint('One person at a time please');
            drawOverlay(video, out.boundingBox, false);
          } else {
            const live = livenessRef.current.evaluate({
              timestampMs: now,
              landmarks: out.landmarks,
              blendshapes: out.blendshapes,
              poseAndQuality: out.poseAndQuality,
              strictness,
            });

            setLivenessBadge({ passed: live.passed, score: live.score });
            drawOverlay(video, out.boundingBox, live.passed);

            if (!live.passed) {
              setHudHint(live.hint);
            } else if (out.poseAndQuality.qualityIssue) {
              setHudHint(out.poseAndQuality.qualityIssue);
            } else if (out.embedding) {
              if (decryptedGallery.length === 0) {
                setHudHint('No enrolled templates in this gym yet');
              } else {
                const match = matchEmbeddingAgainstGallery(
                  out.embedding,
                  decryptedGallery,
                  threshold
                );

                if (match.matched && match.memberId) {
                  unknownLiveStreak = 0;
                  if (candidateMemberId === match.memberId) {
                    candidateStreak++;
                  } else {
                    candidateMemberId = match.memberId;
                    candidateStreak = 1;
                  }

                  // Instant match if ultra-high confidence, otherwise 2-frame confirmation
                  const confirmed =
                    candidateStreak >= 2 || match.similarity >= threshold + 0.11;

                  if (confirmed) {
                    const matchedMember = membersById.get(match.memberId);
                    const lastShown =
                      recentDisplayCooldownRef.current.get(match.memberId) ?? 0;

                    if (matchedMember && Date.now() - lastShown >= 7500) {
                      recentDisplayCooldownRef.current.set(match.memberId, Date.now());
                      candidateMemberId = null;
                      candidateStreak = 0;

                      const attendanceRes = await validateAndRecordAttendance({
                        gymId: activeGym.id,
                        member: matchedMember,
                        settings: kioskSettings,
                        verificationMethod: 'face_ai',
                        confidenceScore: match.similarity,
                        livenessScore: live.score,
                        isOnline,
                      });

                      if (attendanceRes.outcome === 'checked_out') {
                        playKioskFeedbackSound('success');
                        setBanner({
                          kind: 'checked_out',
                          member: matchedMember,
                          title: `Goodbye, ${matchedMember.first_name}!`,
                          subtitle: attendanceRes.message,
                          checkInTime: attendanceRes.checkOutTime,
                          similarity: match.similarity,
                          livenessScore: live.score,
                          expiresAtMs: Date.now() + 4200,
                        });
                      } else if (
                        attendanceRes.outcome === 'checked_in' ||
                        attendanceRes.outcome === 'queued_offline'
                      ) {
                        playKioskFeedbackSound('success');
                        setBanner({
                          kind: attendanceRes.outcome,
                          member: matchedMember,
                          title: `Welcome, ${matchedMember.first_name}!`,
                          subtitle: attendanceRes.message,
                          checkInTime: attendanceRes.checkInTime,
                          similarity: match.similarity,
                          livenessScore: live.score,
                          expiresAtMs: Date.now() + 4200,
                        });
                        if (attendanceRes.outcome === 'queued_offline' && isOnline) {
                          void triggerOfflineSync();
                        }
                      } else if (attendanceRes.outcome === 'duplicate') {
                        playKioskFeedbackSound('duplicate');
                        setBanner({
                          kind: 'duplicate',
                          member: matchedMember,
                          title: `${matchedMember.first_name} ${matchedMember.last_name ?? ''}`.trim(),
                          subtitle: attendanceRes.message,
                          checkInTime: attendanceRes.existingCheckIn,
                          similarity: match.similarity,
                          livenessScore: live.score,
                          expiresAtMs: Date.now() + 3800,
                        });
                      } else {
                        playKioskFeedbackSound('warning');
                        setBanner({
                          kind: attendanceRes.outcome === 'frozen' ? 'frozen' : 'expired',
                          member: matchedMember,
                          title:
                            attendanceRes.outcome === 'frozen'
                              ? 'Membership Frozen'
                              : 'Membership Expired',
                          subtitle: attendanceRes.message,
                          similarity: match.similarity,
                          livenessScore: live.score,
                          expiresAtMs: Date.now() + 4800,
                        });
                      }
                    } else {
                      setHudHint('Recognized — welcome!');
                    }
                  } else {
                    setHudHint('Confirming identity…');
                  }
                } else {
                  candidateMemberId = null;
                  candidateStreak = 0;
                  unknownLiveStreak++;
                  setHudHint('Scanning face…');

                  if (
                    unknownLiveStreak >= 3 &&
                    Date.now() - lastUnrecognizedAlertAtRef.current >= 5500
                  ) {
                    lastUnrecognizedAlertAtRef.current = Date.now();
                    unknownLiveStreak = 0;
                    playKioskFeedbackSound('warning');
                    setBanner({
                      kind: 'unrecognized',
                      member: null,
                      title: 'Face Not Recognized',
                      subtitle:
                        'We could not match your face to an enrolled profile. Ask reception to enroll, or tap "Use Member ID / PIN" below.',
                      expiresAtMs: Date.now() + 4200,
                    });
                  }
                }
              }
            }
          }
        } catch {
          // Transient frame error
        } finally {
          processingInFlight = false;
        }
      }

      rafId = window.requestAnimationFrame(() => {
        void loop();
      });
    };

    rafId = window.requestAnimationFrame(() => {
      void loop();
    });

    return () => {
      active = false;
      window.cancelAnimationFrame(rafId);
    };
  }, [
    cameraError,
    engineLoadingText,
    activeGym,
    decryptedGallery,
    kioskSettings,
    membersById,
    isOnline,
    triggerOfflineSync,
  ]);

  // Alternative Check-In (Member #ID + Alternative PIN or Last 4 of Registered Phone)
  const handleAlternativeCheckIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGym) return;

    const cleanId = Number(altMemberNumber.trim());
    const secret = altSecret.trim();
    if (!cleanId || !secret) {
      setAltError('Enter your numeric Member ID and your PIN (or last 4 digits of phone).');
      return;
    }

    const foundMember = members.find((m) => Number(m.member_id) === cleanId);
    if (!foundMember) {
      setAltError('Member ID not found at this gym.');
      return;
    }

    setAltSubmitting(true);
    setAltError(null);

    try {
      let verified = false;

      // Fallback verification: last 4 digits of registered phone number
      if (foundMember.phone) {
        const digitsOnly = foundMember.phone.replace(/\D/g, '');
        if (digitsOnly.length >= 4 && secret === digitsOnly.slice(-4)) {
          verified = true;
        }
      }

      if (!verified) {
        setAltError('Incorrect verification code (use last 4 digits of your registered phone number).');
        return;
      }

      const res = await validateAndRecordAttendance({
        gymId: activeGym.id,
        member: foundMember,
        settings: kioskSettings,
        verificationMethod: 'member_pin',
        confidenceScore: null,
        livenessScore: null,
        isOnline,
      });

      altCheckInDialogRef.current?.close();
      setAltMemberNumber('');
      setAltSecret('');

      if (res.outcome === 'checked_out') {
        playKioskFeedbackSound('success');
        setBanner({
          kind: 'checked_out',
          member: foundMember,
          title: `Goodbye, ${foundMember.first_name}!`,
          subtitle: res.message,
          checkInTime: res.checkOutTime,
          expiresAtMs: Date.now() + 4500,
        });
      } else if (res.outcome === 'checked_in' || res.outcome === 'queued_offline') {
        playKioskFeedbackSound('success');
        setBanner({
          kind: res.outcome,
          member: foundMember,
          title: `Welcome, ${foundMember.first_name}!`,
          subtitle: res.message,
          checkInTime: res.checkInTime,
          expiresAtMs: Date.now() + 4500,
        });
      } else if (res.outcome === 'duplicate') {
        playKioskFeedbackSound('duplicate');
        setBanner({
          kind: 'duplicate',
          member: foundMember,
          title: `${foundMember.first_name} ${foundMember.last_name ?? ''}`.trim(),
          subtitle: res.message,
          checkInTime: res.existingCheckIn,
          expiresAtMs: Date.now() + 4000,
        });
      } else {
        playKioskFeedbackSound('warning');
        setBanner({
          kind: res.outcome === 'frozen' ? 'frozen' : 'expired',
          member: foundMember,
          title: res.outcome === 'frozen' ? 'Membership Frozen' : 'Membership Expired',
          subtitle: res.message,
          expiresAtMs: Date.now() + 4800,
        });
      }
    } finally {
      setAltSubmitting(false);
    }
  };

  const handleVerifyExitPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGym) {
      onExitKiosk();
      return;
    }

    if (kioskSettings?.kiosk_exit_pin) {
      if (exitPin.trim() !== kioskSettings.kiosk_exit_pin) {
        setExitError('Incorrect Admin Exit PIN.');
        return;
      }
    }

    exitDialogRef.current?.close();
    onExitKiosk();
  };

  return (
    <div className="kiosk-fullscreen">
      {/* Live Mirrored Front-Camera Feed + Real-Time Face Bracket Overlay */}
      <div className="kiosk-stage">
        <video
          ref={videoRef}
          className="kiosk-video mirrored-video"
          playsInline
          muted
          autoPlay
        />
        <canvas ref={overlayCanvasRef} className="kiosk-overlay-canvas" />
        <div className="kiosk-reticle-guide" aria-hidden="true" />
      </div>

      {/* Top Safe-Area Kiosk Header */}
      <header className="kiosk-topbar">
        <div className="kiosk-gym-chip">
          <div className={`kiosk-gym-logo${gymLogoUrl ? ' has-custom-logo' : ''}`}>
            <GymLogo logoUrl={gymLogoUrl} gymName={activeGym?.name} size={24} className="icon-emerald" />
          </div>
          <div>
            <strong>{activeGym?.name ?? 'Zealeye'}</strong>
            <span>{clockText} &bull; Zealeye AI Attendance</span>
          </div>
        </div>

        <div className="kiosk-status-cluster">
          <span
            className={`kiosk-pill ${livenessBadge.passed ? 'pill-live' : ''}`}
            role="status"
          >
            <ShieldCheck size={14} aria-hidden="true" />
            {livenessBadge.passed
              ? `3D Live (${Math.round(livenessBadge.score * 100)}%)`
              : 'Anti-Spoof Active'}
          </span>

          <span className={`kiosk-pill ${isOnline ? 'pill-online' : 'pill-offline'}`}>
            {isOnline ? <Wifi size={14} aria-hidden="true" /> : <CloudOff size={14} aria-hidden="true" />}
            {isOnline ? 'Online' : 'Offline Sync Ready'}
            {pendingOfflineCount > 0 && ` (${pendingOfflineCount})`}
          </span>

          <button
            type="button"
            className="kiosk-lock-btn"
            aria-label="Exit kiosk mode to Admin Console"
            onClick={() => {
              setExitPin('');
              setExitError(null);
              exitDialogRef.current?.showModal();
            }}
          >
            <Lock size={17} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Camera Permission / Engine Loading States */}
      {(engineLoadingText || cameraError) && (
        <div className="kiosk-center-state" role="alert">
          {cameraError ? (
            <>
              <CameraOff size={44} className="icon-amber" aria-hidden="true" />
              <h1>Camera Permission Required</h1>
              <p>{cameraError}</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void bootCameraAndEngine()}
              >
                <RefreshCw size={17} aria-hidden="true" />
                Retry Front Camera
              </button>
            </>
          ) : (
            <>
              <ScanFace size={44} className="icon-emerald pulse-icon" aria-hidden="true" />
              <h1>{engineLoadingText}</h1>
              <p>Running 100% on-device — biometric vectors never leave encrypted storage.</p>
            </>
          )}
        </div>
      )}

      {/* Recognition Result Card (Member Name, Photo, Membership Status, Expired / Unrecognized Alerts) */}
      {banner && (
        <section
          className={`kiosk-result-card result-${banner.kind}`}
          role="status"
          aria-live="assertive"
        >
          <div className="result-avatar-wrap">
            {banner.member ? (
              banner.member.avatar_url ? (
                <img
                  src={banner.member.avatar_url}
                  alt={`${banner.member.first_name} ${banner.member.last_name ?? ''}`.trim()}
                  className="result-avatar"
                />
              ) : (
                <div className="result-avatar result-initials" aria-hidden="true">
                  {`${banner.member.first_name[0] ?? ''}${banner.member.last_name?.[0] ?? ''}`.toUpperCase()}
                </div>
              )
            ) : (
              <div className="result-avatar result-unknown" aria-hidden="true">
                <UserX size={34} />
              </div>
            )}
          </div>

          <div className="result-content">
            <div className="result-badges">
              {banner.member && (
                <span className={`status-pill status-${banner.member.status}`}>
                  {banner.kind === 'expired'
                    ? 'EXPIRED'
                    : banner.kind === 'frozen'
                      ? 'FROZEN'
                      : banner.member.status.toUpperCase()}
                </span>
              )}
              {banner.member && (
                <span className="member-id-tag">Member #{banner.member.member_id}</span>
              )}
              {banner.kind === 'queued_offline' && (
                <span className="offline-queued-tag">Saved Offline — Auto-Sync</span>
              )}
            </div>

            <h2>{banner.title}</h2>
            <p className="result-message">{banner.subtitle}</p>

            {banner.member?.plan_expires_on && (
              <div className="result-meta-row">
                <span>Plan valid thru: {banner.member.plan_expires_on}</span>
                {banner.similarity !== undefined && (
                  <span>
                    Match {(banner.similarity * 100).toFixed(1)}% &bull; Liveness{' '}
                    {Math.round((banner.livenessScore ?? 0.92) * 100)}%
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="result-icon" aria-hidden="true">
            {banner.kind === 'checked_in' || banner.kind === 'checked_out' || banner.kind === 'queued_offline' ? (
              <CheckCircle2 size={38} />
            ) : banner.kind === 'duplicate' ? (
              <ShieldCheck size={36} />
            ) : (
              <AlertTriangle size={38} />
            )}
          </div>
        </section>
      )}

      {/* Bottom Safe-Area Kiosk Prompt & Alternative Check-In Button */}
      <footer className="kiosk-bottombar">
        <div className="kiosk-live-prompt" role="status" aria-live="polite">
          <span>{hudHint}</span>
          {fpsText && <small>{fpsText}</small>}
        </div>

        <button
          type="button"
          className="btn btn-kiosk-alt"
          onClick={() => {
            setAltError(null);
            setAltMemberNumber('');
            setAltSecret('');
            altCheckInDialogRef.current?.showModal();
          }}
        >
          <KeyRound size={17} aria-hidden="true" />
          Use Member ID / PIN
        </button>
      </footer>

      {/* Alternative Attendance Check-In Dialog (Fallback) */}
      <dialog ref={altCheckInDialogRef} className="app-dialog" aria-labelledby={altTitleId}>
        <h1 id={altTitleId}>Check In with Member ID</h1>
        <p className="muted-copy">
          Prefer not to use facial recognition? Enter your Member #ID and your Check-In PIN (or the
          last 4 digits of your registered phone number).
        </p>
        <form onSubmit={handleAlternativeCheckIn} className="dialog-body">
          <div className="field">
            <label htmlFor="alt-member-num">
              Member #ID <span aria-hidden="true">*</span>
            </label>
            <input
              id="alt-member-num"
              name="member_number"
              type="text"
              inputMode="numeric"
              required
              autoFocus
              value={altMemberNumber}
              onChange={(e) => setAltMemberNumber(e.target.value.replace(/\D/g, ''))}
              placeholder="e.g. 1001"
              autoComplete="off"
              enterKeyHint="next"
            />
          </div>

          <div className="field">
            <label htmlFor="alt-secret">
              Check-In PIN or Phone Last 4 Digits <span aria-hidden="true">*</span>
            </label>
            <input
              id="alt-secret"
              name="pin_or_phone4"
              type="password"
              inputMode="numeric"
              required
              maxLength={6}
              value={altSecret}
              onChange={(e) => setAltSecret(e.target.value.replace(/\D/g, ''))}
              placeholder="4–6 digits"
              autoComplete="off"
              enterKeyHint="done"
            />
          </div>

          {altError && (
            <div className="alert-banner alert-danger" role="alert">
              {altError}
            </div>
          )}

          <div className="dialog-footer">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => altCheckInDialogRef.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={altSubmitting}>
              {altSubmitting ? 'Verifying…' : 'Verify & Check In'}
            </button>
          </div>
        </form>
      </dialog>

      {/* Admin Kiosk Exit Lock Dialog */}
      <dialog ref={exitDialogRef} className="app-dialog" aria-labelledby={exitTitleId}>
        <h1 id={exitTitleId}>Exit Full-Screen Kiosk Mode</h1>
        <form onSubmit={handleVerifyExitPin} className="dialog-body">
          {kioskSettings?.kiosk_exit_pin ? (
            <div className="field">
              <label htmlFor="exit-pin-input">
                Enter Kiosk Admin Exit PIN <span aria-hidden="true">*</span>
              </label>
              <input
                id="exit-pin-input"
                name="exit_pin"
                type="password"
                inputMode="numeric"
                required
                autoFocus
                maxLength={8}
                value={exitPin}
                onChange={(e) => {
                  setExitPin(e.target.value.replace(/\D/g, ''));
                  if (exitError) setExitError(null);
                }}
                placeholder="Admin PIN"
                autoComplete="off"
              />
            </div>
          ) : (
            <p className="muted-copy">
              Tip: Set a Kiosk Admin Exit PIN in <strong>Kiosk &amp; Liveness Settings</strong> so
              members cannot exit Kiosk Mode on the mounted phone.
            </p>
          )}

          {exitError && (
            <div className="alert-banner alert-danger" role="alert">
              {exitError}
            </div>
          )}

          <div className="dialog-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => exitDialogRef.current?.close()}
            >
              Stay in Kiosk
            </button>
            <button type="submit" className="btn btn-primary">
              Return to Admin Console
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
