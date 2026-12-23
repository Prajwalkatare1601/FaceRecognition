import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import type { Member } from '../types/database';
import { useGym } from '../context/GymContext';
import { getSupabaseClient } from '../lib/supabase';
import { encryptBiometricTemplate, hashPinCode } from '../lib/crypto';
import {
  capturePortraitBlob,
  startFrontCameraStream,
  stopCameraStream,
} from '../lib/camera';
import {
  cosineSimilarity,
  initFaceEngine,
  processVideoFrame,
} from '../lib/faceEngine';
import { LivenessTracker } from '../lib/liveness';

interface FaceEnrollmentModalProps {
  member: Member | null;
  onClose: () => void;
  onCompleted: () => Promise<void>;
}

type PoseTarget = {
  id: 'center' | 'left' | 'right';
  label: string;
  instruction: string;
};

const ENROLLMENT_POSES: readonly PoseTarget[] = [
  {
    id: 'center',
    label: 'Pose 1: Look Straight',
    instruction: 'Center face in the oval and look directly at the camera',
  },
  {
    id: 'left',
    label: 'Pose 2: Slight Turn Left',
    instruction: 'Turn your head slightly to your left (~10–20°)',
  },
  {
    id: 'right',
    label: 'Pose 3: Slight Turn Right',
    instruction: 'Turn your head slightly to your right (~10–20°)',
  },
];

export function FaceEnrollmentModal({
  member,
  onClose,
  onCompleted,
}: FaceEnrollmentModalProps): React.JSX.Element | null {
  const {
    activeGym,
    user,
    biometricPassphrase,
    biometricKeyUnlocked,
    consentsByMemberId,
  } = useGym();

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const livenessRef = useRef<LivenessTracker>(new LivenessTracker());
  const centerYawBaselineRef = useRef<number>(0);

  const existingConsent = member ? consentsByMemberId.get(member.id) : undefined;

  const [step, setStep] = useState<'consent' | 'capture'>('consent');
  const [consentChecked, setConsentChecked] = useState<boolean>(
    Boolean(existingConsent?.consent_granted)
  );
  const [consentMethod, setConsentMethod] = useState<'in_person_admin' | 'member_signed'>(
    existingConsent?.consent_method === 'member_signed' ? 'member_signed' : 'in_person_admin'
  );
  const [consentNote, setConsentNote] = useState<string>(
    existingConsent?.consented_by_note ?? ''
  );
  const [altPin, setAltPin] = useState<string>('');
  const [updateAvatarPhoto, setUpdateAvatarPhoto] = useState<boolean>(!member?.avatar_url);

  const [engineMessage, setEngineMessage] = useState<string>('Initializing ML engine…');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [liveHint, setLiveHint] = useState<string>('Position face inside guide');
  const [liveYaw, setLiveYaw] = useState<number>(0);
  const [liveQuality, setLiveQuality] = useState<number>(0);
  const [livenessPassed, setLivenessPassed] = useState<boolean>(false);

  const [capturedEmbeddings, setCapturedEmbeddings] = useState<Float32Array[]>([]);
  const [capturedThumbnails, setCapturedThumbnails] = useState<string[]>([]);
  const [portraitBlob, setPortraitBlob] = useState<Blob | null>(null);
  const [manualCaptureRequested, setManualCaptureRequested] = useState<boolean>(false);
  const manualCaptureRef = useRef<boolean>(false);

  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const titleId = useId();
  const consentCheckId = useId();
  const methodAdminId = useId();
  const methodSignedId = useId();
  const noteId = useId();
  const pinId = useId();
  const avatarCheckId = useId();

  useEffect(() => {
    manualCaptureRef.current = manualCaptureRequested;
  }, [manualCaptureRequested]);

  // Open native modal dialog when member is set
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !member) return;

    setStep('consent');
    setConsentChecked(Boolean(existingConsent?.consent_granted));
    setConsentMethod(
      existingConsent?.consent_method === 'member_signed' ? 'member_signed' : 'in_person_admin'
    );
    setConsentNote(existingConsent?.consented_by_note ?? '');
    setAltPin('');
    setUpdateAvatarPhoto(!member.avatar_url);
    setCapturedEmbeddings([]);
    setCapturedThumbnails([]);
    setPortraitBlob(null);
    setErrorMsg(null);
    setCameraError(null);
    livenessRef.current.reset();

    if (!dialog.open) {
      dialog.showModal();
    }

    const handleNativeClose = () => {
      stopCameraStream(streamRef.current);
      streamRef.current = null;
      onClose();
    };

    dialog.addEventListener('close', handleNativeClose);
    return () => {
      dialog.removeEventListener('close', handleNativeClose);
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
  }, [member, existingConsent, onClose]);

  const startCaptureCamera = useCallback(async () => {
    setCameraError(null);
    setEngineMessage('Loading on-device MediaPipe + ArcFace ONNX models…');
    try {
      await initFaceEngine((stage) => setEngineMessage(stage));
      const cam = await startFrontCameraStream();
      if (!cam.stream) {
        setCameraError(cam.errorMessage ?? 'Camera unavailable.');
        return;
      }
      streamRef.current = cam.stream;
      if (videoRef.current) {
        videoRef.current.srcObject = cam.stream;
        await videoRef.current.play().catch(() => {});
      }
      setEngineMessage('');
    } catch (err) {
      setCameraError(
        err instanceof Error ? err.message : 'Failed to initialize on-device ML models.'
      );
    }
  }, []);

  useEffect(() => {
    if (step !== 'capture' || !member) return;
    void startCaptureCamera();
    return () => {
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
  }, [step, member, startCaptureCamera]);

  // Continuous real-time 3-pose enrollment loop
  useEffect(() => {
    if (step !== 'capture' || cameraError || capturedEmbeddings.length >= 3) return;

    let active = true;
    let rafId = 0;
    let lastInferenceAt = 0;
    let poseHoldFrames = 0;

    const currentPoseIndex = capturedEmbeddings.length;
    const targetPose = ENROLLMENT_POSES[currentPoseIndex];

    const tick = async () => {
      if (!active) return;
      const video = videoRef.current;
      const now = performance.now();

      if (video && video.readyState >= 2 && now - lastInferenceAt >= 130) {
        lastInferenceAt = now;
        try {
          const out = await processVideoFrame(video, true);
          if (!active) return;

          if (!out.faceDetected || !out.landmarks || !out.poseAndQuality) {
            poseHoldFrames = 0;
            setLiveHint('Position member’s face inside the oval guide');
            setLiveQuality(0);
          } else if (out.multipleFaces) {
            poseHoldFrames = 0;
            setLiveHint('Multiple faces close to camera — ensure only the member is in frame');
          } else {
            const pq = out.poseAndQuality;
            setLiveYaw(Math.round(pq.yawDeg));
            setLiveQuality(pq.qualityScore);

            const live = livenessRef.current.evaluate({
              timestampMs: now,
              landmarks: out.landmarks,
              blendshapes: out.blendshapes,
              poseAndQuality: pq,
              strictness: 'standard',
            });
            if (live.passed) {
              setLivenessPassed(true);
            }

            if (pq.qualityIssue) {
              poseHoldFrames = 0;
              setLiveHint(pq.qualityIssue);
            } else if (!out.embedding) {
              setLiveHint('Aligning facial landmarks…');
            } else {
              // Check target angle relative to front baseline
              let angleMatches = false;
              const yawDelta = pq.yawDeg - centerYawBaselineRef.current;

              if (targetPose.id === 'center') {
                angleMatches = Math.abs(pq.yawDeg) <= 13 && Math.abs(pq.pitchDeg) <= 18;
              } else if (targetPose.id === 'left') {
                // Depending on camera mirror orientation, turning head one way shifts yaw >= 7 deg
                angleMatches = Math.abs(yawDelta) >= 7;
              } else if (targetPose.id === 'right') {
                // Opposite direction from Pose 2 (or distinct pitch/yaw angle)
                const pose2Img = capturedEmbeddings.length === 2;
                angleMatches =
                  (pose2Img && Math.abs(yawDelta) >= 6) || manualCaptureRef.current;
              }

              if (manualCaptureRef.current) {
                angleMatches = true;
              }

              if (!angleMatches) {
                poseHoldFrames = 0;
                setLiveHint(targetPose.instruction);
              } else {
                poseHoldFrames++;
                setLiveHint(`Hold steady… capturing ${targetPose.label} (${poseHoldFrames}/2)`);

                if (poseHoldFrames >= 2 || manualCaptureRef.current) {
                  manualCaptureRef.current = false;
                  setManualCaptureRequested(false);
                  poseHoldFrames = 0;

                  // Verify consistency with Pose 1 so another person didn't step into frame
                  if (capturedEmbeddings.length > 0) {
                    const simToFirst = cosineSimilarity(capturedEmbeddings[0], out.embedding);
                    if (simToFirst < 0.45) {
                      setErrorMsg(
                        'Face changed significantly from Pose 1. Keep the same member centered and retry.'
                      );
                      return;
                    }
                    // For Pose 3, ensure it isn't identical head direction if auto-capturing
                  } else {
                    centerYawBaselineRef.current = pq.yawDeg;
                    const blob = await capturePortraitBlob(video);
                    if (blob) setPortraitBlob(blob);
                  }

                  setErrorMsg(null);
                  const nextEmbeddings = [...capturedEmbeddings, out.embedding];
                  const nextThumbs = [
                    ...capturedThumbnails,
                    out.alignedDataUrl ?? '',
                  ];
                  setCapturedEmbeddings(nextEmbeddings);
                  setCapturedThumbnails(nextThumbs);
                  return;
                }
              }
            }
          }
        } catch {
          // Transient frame error
        }
      }

      rafId = window.requestAnimationFrame(() => {
        void tick();
      });
    };

    rafId = window.requestAnimationFrame(() => {
      void tick();
    });

    return () => {
      active = false;
      window.cancelAnimationFrame(rafId);
    };
  }, [step, cameraError, capturedEmbeddings, capturedThumbnails]);

  if (!member || !activeGym) return null;

  const fullName = `${member.first_name} ${member.last_name ?? ''}`.trim();

  const handleSaveAlternativePinOnly = async () => {
    const supabase = getSupabaseClient();
    if (!supabase) return;

    if (!altPin || !/^\d{4,6}$/.test(altPin.trim())) {
      setErrorMsg('Enter a 4 to 6 digit numeric PIN to enable PIN-only alternative check-in.');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const pinHash = await hashPinCode(altPin.trim(), `${activeGym.id}:${member.id}`);
      const { error } = await supabase.from('member_biometric_consents').upsert(
        {
          gym_id: activeGym.id,
          member_id: member.id,
          consent_granted: false,
          consent_version: 'v1.0',
          consent_method: 'revoked',
          consented_by_note: 'Opted for alternative Member ID + PIN check-in (no biometric scan)',
          recorded_by: user?.id ?? null,
          revoked_at: new Date().toISOString(),
          alternative_pin_hash: pinHash,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'gym_id,member_id' }
      );

      if (error) throw error;
      await onCompleted();
      dialogRef.current?.close();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save alternative PIN.');
    } finally {
      setSaving(false);
    }
  };

  const handleProceedToCapture = (e: React.FormEvent) => {
    e.preventDefault();
    if (!biometricKeyUnlocked || !biometricPassphrase) {
      setErrorMsg('Unlock the Gym Biometric Vault on the dashboard first.');
      return;
    }
    if (!consentChecked) {
      setErrorMsg(
        'Explicit member consent is required before scanning facial biometrics. Alternatively, configure an Alternative PIN below.'
      );
      return;
    }
    if (altPin.trim() && !/^\d{4,6}$/.test(altPin.trim())) {
      setErrorMsg('Optional Alternative Check-In PIN must be 4 to 6 digits.');
      return;
    }
    setErrorMsg(null);
    setStep('capture');
  };

  const handleEncryptAndSaveTemplate = async () => {
    const supabase = getSupabaseClient();
    if (!supabase || !biometricPassphrase) return;
    if (capturedEmbeddings.length < 3) {
      setErrorMsg('Please complete all 3 pose captures first.');
      return;
    }
    if (!livenessPassed) {
      setErrorMsg(
        'Liveness signal was insufficient during capture. Reset poses and ensure a live person blinks or turns naturally.'
      );
      return;
    }

    setSaving(true);
    setErrorMsg(null);

    try {
      const pinHash =
        altPin.trim().length >= 4
          ? await hashPinCode(altPin.trim(), `${activeGym.id}:${member.id}`)
          : existingConsent?.alternative_pin_hash ?? null;

      // 1. Record explicit biometric consent first (enforced by Postgres trigger!)
      const { error: consentErr } = await supabase.from('member_biometric_consents').upsert(
        {
          gym_id: activeGym.id,
          member_id: member.id,
          consent_granted: true,
          consent_version: 'v1.0',
          consent_method: consentMethod,
          consented_by_note: consentNote.trim() || null,
          recorded_by: user?.id ?? null,
          granted_at: new Date().toISOString(),
          revoked_at: null,
          alternative_pin_hash: pinHash,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'gym_id,member_id' }
      );
      if (consentErr) throw consentErr;

      // 2. Encrypt 512-D embeddings on-device with AES-256-GCM + AAD (gym_id, member_id)
      const encryptedPayload = await encryptBiometricTemplate({
        poses: capturedEmbeddings,
        passphrase: biometricPassphrase,
        gymId: activeGym.id,
        memberId: member.id,
      });

      // 3. Upsert encrypted template ciphertext to Supabase
      const { error: tplErr } = await supabase.from('member_face_templates').upsert(
        {
          gym_id: activeGym.id,
          member_id: member.id,
          encrypted_embedding: encryptedPayload.encrypted_embedding,
          encryption_iv: encryptedPayload.encryption_iv,
          encryption_salt: encryptedPayload.encryption_salt,
          key_fingerprint: encryptedPayload.key_fingerprint,
          model_version: 'mobilefacenet_arcface_512_v1',
          sample_count: capturedEmbeddings.length,
          quality_score: Number(Math.max(0.75, liveQuality).toFixed(4)),
          enrolled_by: user?.id ?? null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'gym_id,member_id' }
      );
      if (tplErr) throw tplErr;

      // 4. Optional: Upload portrait avatar to 'avatars' bucket for recognition card display
      if (updateAvatarPhoto && portraitBlob) {
        const storagePath = `${activeGym.id}/${member.id}-${Date.now()}.jpg`;
        const { error: upErr } = await supabase.storage
          .from('avatars')
          .upload(storagePath, portraitBlob, {
            contentType: 'image/jpeg',
            upsert: true,
          });
        if (!upErr) {
          const { data: pubUrl } = supabase.storage.from('avatars').getPublicUrl(storagePath);
          if (pubUrl?.publicUrl) {
            await supabase
              .from('members')
              .update({ avatar_url: pubUrl.publicUrl })
              .eq('id', member.id)
              .eq('gym_id', activeGym.id);
          }
        }
      }

      await onCompleted();
      dialogRef.current?.close();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save encrypted facial template.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialogRef} className="app-dialog dialog-wide" aria-labelledby={titleId}>
      <div className="dialog-header">
        <div>
          <h1 id={titleId}>Enroll Biometric Face Template — {fullName}</h1>
          <p className="dialog-subtitle">
            Member #{member.member_id} &bull; Status:{' '}
            <span className={`status-pill status-${member.status}`}>{member.status}</span>
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close enrollment dialog"
          onClick={() => dialogRef.current?.close()}
        >
          <X size={20} aria-hidden="true" />
        </button>
      </div>

      {step === 'consent' ? (
        <form onSubmit={handleProceedToCapture} className="dialog-body">
          <div className="consent-box">
            <div className="consent-box-title">
              <ShieldCheck size={20} aria-hidden="true" />
              <strong>Member Biometric Privacy &amp; Consent Notice (v1.0)</strong>
            </div>
            <ul>
              <li>
                Face images are converted <strong>on-device</strong> into a 512-dimension mathematical
                vector and encrypted locally using <strong>AES-256-GCM</strong> before storage.
              </li>
              <li>
                Used exclusively for hands-free attendance check-in at <strong>{activeGym.name}</strong>.
              </li>
              <li>
                Participation is voluntary — members may revoke consent at any time (which
                immediately purges their encrypted template) and check in using a Member ID + PIN.
              </li>
            </ul>

            <div className="checkbox-inline consent-confirm">
              <input
                id={consentCheckId}
                name="consent_granted"
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked(e.target.checked)}
              />
              <label htmlFor={consentCheckId}>
                <strong>{fullName}</strong> has been informed and explicitly consents to biometric
                facial attendance enrollment.
              </label>
            </div>
          </div>

          <fieldset className="form-fieldset">
            <legend>Consent Verification Method</legend>
            <div className="radio-group">
              <div className="checkbox-inline">
                <input
                  id={methodAdminId}
                  type="radio"
                  name="consent_method"
                  value="in_person_admin"
                  checked={consentMethod === 'in_person_admin'}
                  onChange={() => setConsentMethod('in_person_admin')}
                />
                <label htmlFor={methodAdminId}>In-person verbal/screen consent verified by staff</label>
              </div>
              <div className="checkbox-inline">
                <input
                  id={methodSignedId}
                  type="radio"
                  name="consent_method"
                  value="member_signed"
                  checked={consentMethod === 'member_signed'}
                  onChange={() => setConsentMethod('member_signed')}
                />
                <label htmlFor={methodSignedId}>Signed written / digital membership consent form</label>
              </div>
            </div>
          </fieldset>

          <div className="form-grid-2">
            <div className="field">
              <label htmlFor={pinId}>Optional Alternative Check-In PIN (4–6 digits)</label>
              <input
                id={pinId}
                name="alternative_pin"
                type="text"
                inputMode="numeric"
                pattern="\d{4,6}"
                maxLength={6}
                value={altPin}
                onChange={(e) => setAltPin(e.target.value.replace(/\D/g, ''))}
                placeholder="e.g. 4829"
                autoComplete="off"
              />
              <span className="field-hint">
                Allows kiosk check-in via Member #{member.member_id} + PIN without camera.
              </span>
            </div>

            <div className="field">
              <label htmlFor={noteId}>Consent Audit Note (optional)</label>
              <input
                id={noteId}
                name="consent_note"
                type="text"
                value={consentNote}
                onChange={(e) => setConsentNote(e.target.value)}
                placeholder="e.g. Front desk onboarding"
              />
            </div>
          </div>

          <div className="checkbox-inline">
            <input
              id={avatarCheckId}
              name="update_avatar"
              type="checkbox"
              checked={updateAvatarPhoto}
              onChange={(e) => setUpdateAvatarPhoto(e.target.checked)}
            />
            <label htmlFor={avatarCheckId}>
              Save portrait photo during enrollment for Kiosk check-in welcome card
            </label>
          </div>

          {errorMsg && (
            <div className="alert-banner alert-danger" role="alert">
              {errorMsg}
            </div>
          )}

          <div className="dialog-footer">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={saving}
              onClick={handleSaveAlternativePinOnly}
            >
              <KeyRound size={16} aria-hidden="true" />
              Opt Out of Face &amp; Save PIN Only
            </button>
            <div className="footer-right">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => dialogRef.current?.close()}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-primary">
                <Camera size={16} aria-hidden="true" />
                Continue to Face Scan
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="dialog-body">
          <div className="enrollment-scanner-layout">
            <div className="enrollment-video-box">
              <video
                ref={videoRef}
                className="mirrored-video"
                playsInline
                muted
                autoPlay
              />
              <div className="face-oval-guide" aria-hidden="true" />
              <div className="scanner-hud-top">
                <span className="hud-chip">Yaw: {liveYaw}&deg;</span>
                <span className={`hud-chip ${livenessPassed ? 'chip-ok' : ''}`}>
                  {livenessPassed ? '3D Liveness OK' : 'Checking Liveness…'}
                </span>
              </div>
              <div className="scanner-hud-bottom" role="status" aria-live="polite">
                {engineMessage || cameraError || liveHint}
              </div>
            </div>

            <div className="enrollment-sidebar">
              <h2>3-Angle ArcFace Capture</h2>
              <p className="muted-copy">
                Multi-angle embeddings improve walk-up recognition accuracy under varied gym
                lighting and head angles.
              </p>

              <ol className="pose-checklist">
                {ENROLLMENT_POSES.map((pose, idx) => {
                  const done = idx < capturedEmbeddings.length;
                  const active = idx === capturedEmbeddings.length;
                  return (
                    <li
                      key={pose.id}
                      className={`pose-step ${done ? 'done' : active ? 'active' : ''}`}
                      aria-current={active ? 'step' : undefined}
                    >
                      <div className="pose-thumb">
                        {capturedThumbnails[idx] ? (
                          <img src={capturedThumbnails[idx]} alt={`${pose.label} aligned crop`} />
                        ) : (
                          <span>{idx + 1}</span>
                        )}
                      </div>
                      <div>
                        <strong>{pose.label}</strong>
                        <span>{done ? '512-D Vector Extracted' : pose.instruction}</span>
                      </div>
                      {done && <CheckCircle2 size={18} className="icon-emerald" aria-hidden="true" />}
                    </li>
                  );
                })}
              </ol>

              <div className="pose-actions">
                {capturedEmbeddings.length < 3 && !cameraError && !engineMessage && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setManualCaptureRequested(true)}
                  >
                    <Sparkles size={15} aria-hidden="true" />
                    Capture Current Pose Now
                  </button>
                )}

                {capturedEmbeddings.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setCapturedEmbeddings([]);
                      setCapturedThumbnails([]);
                      livenessRef.current.reset();
                      setLivenessPassed(false);
                      setErrorMsg(null);
                    }}
                  >
                    <RefreshCw size={15} aria-hidden="true" />
                    Reset Poses
                  </button>
                )}
              </div>
            </div>
          </div>

          {errorMsg && (
            <div className="alert-banner alert-danger" role="alert">
              {errorMsg}
            </div>
          )}

          <div className="dialog-footer">
            <button type="button" className="btn btn-ghost" onClick={() => setStep('consent')}>
              Back to Consent
            </button>
            <div className="footer-right">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => dialogRef.current?.close()}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={capturedEmbeddings.length < 3 || saving}
                onClick={handleEncryptAndSaveTemplate}
              >
                <UserCheck size={17} aria-hidden="true" />
                {saving ? 'Encrypting & Saving…' : 'Encrypt (AES-256) & Save Template'}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}
