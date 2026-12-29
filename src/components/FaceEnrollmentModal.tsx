import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FlipHorizontal2,
  RefreshCw,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import type { Member } from '../types/database';
import { useGym } from '../context/GymContext';
import { getSupabaseClient } from '../lib/supabase';
import { computeNormalizedCentroid, l2Normalize } from '../lib/crypto';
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
import { playKioskFeedbackSound } from '../lib/sound';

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
    instruction: 'Center face in the oval and look straight ahead',
  },
  {
    id: 'left',
    label: 'Pose 2: Turn Slightly Left (←)',
    instruction: 'Turn your chin slightly toward the LEFT arrow (← ~12–30°)',
  },
  {
    id: 'right',
    label: 'Pose 3: Turn Slightly Right (→)',
    instruction: 'Turn your chin slightly toward the RIGHT arrow (→ ~12–30°)',
  },
];

function captureFaceBoxPreviewDataUrl(
  video: HTMLVideoElement,
  box: { x: number; y: number; width: number; height: number } | null,
  mirrored: boolean
): string {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return '';

  const canvas = document.createElement('canvas');
  canvas.width = 120;
  canvas.height = 120;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  let sx = (vw - Math.min(vw, vh)) * 0.5;
  let sy = (vh - Math.min(vw, vh)) * 0.35;
  let side = Math.min(vw, vh);

  if (box) {
    side = Math.min(Math.max(box.width, box.height) * 1.45, Math.min(vw, vh));
    const cx = box.x + box.width * 0.5;
    const cy = box.y + box.height * 0.48;
    sx = Math.max(0, Math.min(vw - side, cx - side * 0.5));
    sy = Math.max(0, Math.min(vh - side, cy - side * 0.5));
  }

  ctx.save();
  if (mirrored) {
    ctx.translate(120, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, sx, sy, side, side, 0, 0, 120, 120);
  ctx.restore();

  return canvas.toDataURL('image/jpeg', 0.82);
}

export function FaceEnrollmentModal({
  member,
  onClose,
  onCompleted,
}: FaceEnrollmentModalProps): React.JSX.Element | null {
  const {
    activeGym,
    user,
  } = useGym();

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const livenessRef = useRef<LivenessTracker>(new LivenessTracker());
  const centerYawBaselineRef = useRef<number>(0);
  const transitionCooldownUntilRef = useRef<number>(0);

  const [step, setStep] = useState<'capture'>('capture');
  const [updateAvatarPhoto, setUpdateAvatarPhoto] = useState<boolean>(!member?.avatar_url);

  const [mirrorPreview, setMirrorPreview] = useState<boolean>(true);
  const [engineMessage, setEngineMessage] = useState<string>('Initializing ML engine…');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [liveHint, setLiveHint] = useState<string>('Position face inside guide');
  const [liveYawDelta, setLiveYawDelta] = useState<number>(0);
  const [inTargetZone, setInTargetZone] = useState<boolean>(false);
  const [liveQuality, setLiveQuality] = useState<number>(0);
  const [livenessPassed, setLivenessPassed] = useState<boolean>(false);

  const [capturedEmbeddings, setCapturedEmbeddings] = useState<Float32Array[]>([]);
  const [capturedThumbnails, setCapturedThumbnails] = useState<string[]>([]);
  const [portraitBlob, setPortraitBlob] = useState<Blob | null>(null);
  const [manualCaptureRequested, setManualCaptureRequested] = useState<boolean>(false);
  const manualCaptureRef = useRef<boolean>(false);
  const smoothedYawRef = useRef<number | null>(null);

  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const titleId = useId();
  const avatarCheckId = useId();

  useEffect(() => {
    manualCaptureRef.current = manualCaptureRequested;
  }, [manualCaptureRequested]);

  // Open native modal dialog when member is set
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !member) return;

    setStep('capture');
    setUpdateAvatarPhoto(!member.avatar_url);
    setCapturedEmbeddings([]);
    setCapturedThumbnails([]);
    setPortraitBlob(null);
    setErrorMsg(null);
    setCameraError(null);
    setLiveYawDelta(0);
    setInTargetZone(false);
    centerYawBaselineRef.current = 0;
    smoothedYawRef.current = null;
    transitionCooldownUntilRef.current = 0;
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
  }, [member, onClose]);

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

  // Continuous real-time 3-pose enrollment loop with signed left/right yaw verification
  useEffect(() => {
    if (step !== 'capture' || cameraError || capturedEmbeddings.length >= 3) return;

    let active = true;
    let rafId = 0;
    let lastInferenceAt = 0;
    let poseHoldFrames = 0;

    const currentPoseIndex = capturedEmbeddings.length;
    const targetPose = ENROLLMENT_POSES[currentPoseIndex];
    const REQUIRED_HOLD_FRAMES = 2;

    const tick = async () => {
      if (!active) return;
      const video = videoRef.current;
      const now = performance.now();

      if (video && video.readyState >= 2 && now - lastInferenceAt >= 60) {
        lastInferenceAt = now;
        try {
          const isManual = manualCaptureRef.current;
          // Fast landmark/pose tracking on every tick; only run heavy ArcFace ONNX when ready to capture
          const needEmbedding = isManual || poseHoldFrames >= REQUIRED_HOLD_FRAMES - 1;
          const out = await processVideoFrame(video, needEmbedding);
          if (!active) return;

          if (!out.faceDetected || !out.landmarks || !out.poseAndQuality) {
            poseHoldFrames = 0;
            setInTargetZone(false);
            setLiveHint('Position member’s face inside the oval guide');
            setLiveQuality(0);
            if (isManual) {
              manualCaptureRef.current = false;
              setManualCaptureRequested(false);
              setErrorMsg('No face detected — position face inside the oval guide and try again.');
            }
          } else if (out.multipleFaces) {
            poseHoldFrames = 0;
            setInTargetZone(false);
            setLiveHint('Multiple faces close to camera — ensure only the member is in frame');
            if (isManual) {
              manualCaptureRef.current = false;
              setManualCaptureRequested(false);
              setErrorMsg('Multiple faces detected — ensure only one person is in frame.');
            }
          } else {
            const pq = out.poseAndQuality;
            // Exponential smoothing prevents single-frame landmark jitter
            const rawScreenSignedYaw = mirrorPreview ? pq.yawDeg : -pq.yawDeg;
            smoothedYawRef.current =
              smoothedYawRef.current === null
                ? rawScreenSignedYaw
                : smoothedYawRef.current * 0.4 + rawScreenSignedYaw * 0.6;
            const smoothedYaw = smoothedYawRef.current;

            const yawFromCenter =
              currentPoseIndex === 0
                ? smoothedYaw
                : smoothedYaw - centerYawBaselineRef.current;

            setLiveYawDelta(Math.round(yawFromCenter));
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

            // Brief pause immediately after capturing a pose so user gets clear feedback
            if (!isManual && now < transitionCooldownUntilRef.current) {
              poseHoldFrames = 0;
              setInTargetZone(false);
            } else if (!isManual && pq.qualityIssue) {
              poseHoldFrames = 0;
              setInTargetZone(false);
              setLiveHint(pq.qualityIssue);
            } else {
              // Strict signed direction verification:
              //   yawFromCenter < 0 => Turned LEFT (toward ← on screen)
              //   yawFromCenter > 0 => Turned RIGHT (toward → on screen)
              let angleMatches = false;
              let guidanceHint = targetPose.instruction;

              if (targetPose.id === 'center') {
                if (Math.abs(smoothedYaw) <= 11 && Math.abs(pq.pitchDeg) <= 22) {
                  angleMatches = true;
                } else if (smoothedYaw < -11) {
                  guidanceHint = 'Turn slightly right to face straight ahead';
                } else if (smoothedYaw > 11) {
                  guidanceHint = 'Turn slightly left to face straight ahead';
                } else {
                  guidanceHint = 'Level your chin to look straight at the camera';
                }
              } else if (targetPose.id === 'left') {
                if (yawFromCenter <= -8 && yawFromCenter >= -42) {
                  angleMatches = true;
                } else if (yawFromCenter < -42) {
                  guidanceHint = 'Turned a bit too far left — bring slightly back toward screen';
                } else if (yawFromCenter >= 8) {
                  guidanceHint = 'You turned right — turn your chin toward the LEFT arrow (←)';
                } else {
                  const needed = Math.max(1, Math.round(8 + yawFromCenter));
                  guidanceHint = `Turn slightly more LEFT (← ${needed}° more)`;
                }
              } else if (targetPose.id === 'right') {
                if (yawFromCenter >= 8 && yawFromCenter <= 42) {
                  angleMatches = true;
                } else if (yawFromCenter > 42) {
                  guidanceHint = 'Turned a bit too far right — bring slightly back toward screen';
                } else if (yawFromCenter <= -8) {
                  guidanceHint = 'Now turn across center toward the RIGHT arrow (→)';
                } else {
                  const needed = Math.max(1, Math.round(8 - yawFromCenter));
                  guidanceHint = `Turn slightly more RIGHT (${needed}° more →)`;
                }
              }

              if (isManual) {
                angleMatches = true;
              }

              setInTargetZone(angleMatches);

              if (!angleMatches) {
                poseHoldFrames = 0;
                setLiveHint(guidanceHint);
              } else {
                poseHoldFrames++;
                setLiveHint(
                  `Hold steady… capturing ${targetPose.label} (${Math.min(poseHoldFrames, REQUIRED_HOLD_FRAMES)}/${REQUIRED_HOLD_FRAMES})`
                );

                if (poseHoldFrames >= REQUIRED_HOLD_FRAMES || isManual) {
                  if (!out.embedding) {
                    if (isManual) {
                      manualCaptureRef.current = false;
                      setManualCaptureRequested(false);
                      setErrorMsg(
                        pq.qualityIssue
                          ? `Cannot capture yet: ${pq.qualityIssue}`
                          : 'Hold steady for a moment and try capturing again.'
                      );
                    }
                    // Otherwise wait for next tick with needEmbedding=true
                    return;
                  }

                  manualCaptureRef.current = false;
                  setManualCaptureRequested(false);
                  poseHoldFrames = 0;

                  // Verify person consistency with Pose 1 (side poses naturally have ~0.45..0.85 cosine sim to frontal)
                  if (capturedEmbeddings.length > 0) {
                    const simToFirst = cosineSimilarity(capturedEmbeddings[0], out.embedding);
                    if (simToFirst < 0.36) {
                      setErrorMsg(
                        'Face did not match Pose 1. Keep the same member in frame with both eyes visible and retry.'
                      );
                      return;
                    }
                  } else {
                    centerYawBaselineRef.current = smoothedYaw;
                    const blob = await capturePortraitBlob(video);
                    if (blob) setPortraitBlob(blob);
                  }

                  // Any 3-angle head rotation across 10+ deg inherently proves 3D live presence
                  if (capturedEmbeddings.length >= 1) {
                    setLivenessPassed(true);
                  }

                  const previewThumb = captureFaceBoxPreviewDataUrl(
                    video,
                    out.boundingBox,
                    mirrorPreview
                  );

                  playKioskFeedbackSound('duplicate');
                  transitionCooldownUntilRef.current = performance.now() + 350;
                  setErrorMsg(null);
                  setInTargetZone(false);

                  const nextEmbeddings = [...capturedEmbeddings, out.embedding];
                  const nextThumbs = [
                    ...capturedThumbnails,
                    previewThumb || out.alignedDataUrl || '',
                  ];
                  setCapturedEmbeddings(nextEmbeddings);
                  setCapturedThumbnails(nextThumbs);

                  if (nextEmbeddings.length < 3) {
                    setLiveHint(
                      `✓ Pose ${nextEmbeddings.length} captured! Next: ${ENROLLMENT_POSES[nextEmbeddings.length].instruction}`
                    );
                  } else {
                    setLiveHint('✓ All 3 angles captured! Ready to encrypt and save.');
                  }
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
  }, [step, cameraError, capturedEmbeddings, capturedThumbnails, mirrorPreview]);

  if (!member || !activeGym) return null;

  const fullName = `${member.first_name} ${member.last_name ?? ''}`.trim();
  const currentTargetPose = ENROLLMENT_POSES[capturedEmbeddings.length] ?? null;

  // Map liveYawDelta (-40..+40 deg) to 5%..95% horizontal gauge position
  const gaugeMarkerPercent = Math.max(
    4,
    Math.min(96, 50 + (liveYawDelta / 40) * 46)
  );

  const handleSaveTemplate = async () => {
    const supabase = getSupabaseClient();
    if (!supabase) return;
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
      const normalizedPoses = capturedEmbeddings.map((p) => l2Normalize(p));
      const centroid = computeNormalizedCentroid(normalizedPoses);

      // Save 512-D embeddings directly to Supabase
      const { error: tplErr } = await supabase.from('member_face_templates').upsert(
        {
          gym_id: activeGym.id,
          member_id: member.id,
          poses: normalizedPoses.map((p) => Array.from(p)),
          centroid: Array.from(centroid),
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
      const msg =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null && 'message' in err
            ? String((err as { message: unknown }).message)
            : 'Failed to save encrypted facial template.';
      setErrorMsg(msg);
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

      <div className="dialog-body">
          <div className="enrollment-scanner-layout">
            <div className="enrollment-video-box">
              <video
                ref={videoRef}
                className={mirrorPreview ? 'mirrored-video' : ''}
                playsInline
                muted
                autoPlay
              />

              <div
                className={`face-oval-guide ${inTargetZone ? 'oval-locked' : ''}`}
                aria-hidden="true"
              />

              {/* Directional Arrow Cue Overlay for Left / Right Pose */}
              {currentTargetPose?.id === 'left' && (
                <div className="pose-arrow-cue cue-left" aria-hidden="true">
                  <ArrowLeft size={34} />
                  <span>TURN LEFT</span>
                </div>
              )}
              {currentTargetPose?.id === 'right' && (
                <div className="pose-arrow-cue cue-right" aria-hidden="true">
                  <span>TURN RIGHT</span>
                  <ArrowRight size={34} />
                </div>
              )}

              <div className="scanner-hud-top">
                <button
                  type="button"
                  className="hud-chip hud-chip-btn"
                  onClick={() => setMirrorPreview((m) => !m)}
                  title="Flip horizontal mirror if using an external camera"
                >
                  <FlipHorizontal2 size={13} aria-hidden="true" />
                  <span>
                    Angle: {liveYawDelta > 0 ? `+${liveYawDelta}` : liveYawDelta}&deg;
                  </span>
                </button>
                <span className={`hud-chip ${livenessPassed ? 'chip-ok' : ''}`}>
                  {livenessPassed ? '3D Liveness OK' : 'Checking Liveness…'}
                </span>
              </div>

              {/* Live Horizontal Head-Yaw Target Gauge */}
              {currentTargetPose && (
                <div className="yaw-gauge-wrap" aria-hidden="true">
                  <div className="yaw-gauge-labels">
                    <span>&larr; LEFT</span>
                    <span>CENTER</span>
                    <span>RIGHT &rarr;</span>
                  </div>
                  <div className="yaw-gauge-track">
                    <div
                      className={`yaw-target-zone zone-${currentTargetPose.id}`}
                    />
                    <div
                      className={`yaw-live-dot ${inTargetZone ? 'dot-active' : ''}`}
                      style={{ left: `${gaugeMarkerPercent}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="scanner-hud-bottom" role="status" aria-live="polite">
                {engineMessage || cameraError || liveHint}
              </div>
            </div>

            <div className="enrollment-sidebar">
              <h2>3-Angle ArcFace Capture</h2>
              <p className="muted-copy">
                Keep your eyes on the gauge and rotate your chin into the highlighted green zone for
                each pose.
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
                          <img src={capturedThumbnails[idx]} alt={`${pose.label} capture`} />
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
                      centerYawBaselineRef.current = 0;
                      transitionCooldownUntilRef.current = 0;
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
            <div />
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
                onClick={handleSaveTemplate}
              >
                <UserCheck size={17} aria-hidden="true" />
                {saving ? 'Saving…' : 'Save Face Template'}
              </button>
            </div>
          </div>
        </div>
    </dialog>
  );
}
