import type { LivenessStrictness } from '../types/database';
import type { FacePoseAndQuality, Point3D } from './faceAlignment';

export interface BlendshapeCategory {
  categoryName: string;
  score: number;
}

interface LivenessFrameSample {
  timestampMs: number;
  centerX: number;
  centerY: number;
  faceWidthRatio: number;
  yawDeg: number;
  pitchDeg: number;
  noseDepthRatio: number;
  avgBlink: number;
  expressionEnergy: number;
  brightness: number;
  sharpness: number;
}

export interface LivenessEvaluation {
  passed: boolean;
  score: number; // 0..1
  blinkDetected: boolean;
  parallaxDetected: boolean;
  depthValid: boolean;
  trackedFrames: number;
  hint: string;
}

const WINDOW_MS = 1800;
const MAX_FRAME_GAP_MS = 500;
const MAX_POSITION_JUMP = 0.18;

export class LivenessTracker {
  private samples: LivenessFrameSample[] = [];
  private everBlinkedInTrack = false;

  reset(): void {
    this.samples = [];
    this.everBlinkedInTrack = false;
  }

  evaluate(params: {
    timestampMs: number;
    landmarks: readonly Point3D[];
    blendshapes: readonly BlendshapeCategory[] | undefined;
    poseAndQuality: FacePoseAndQuality;
    strictness: LivenessStrictness;
  }): LivenessEvaluation {
    const { timestampMs, landmarks, blendshapes, poseAndQuality, strictness } = params;

    const nose = landmarks[1];
    const leftCheek = landmarks[234];
    const rightCheek = landmarks[454];
    const leftEyeOuter = landmarks[33];
    const rightEyeOuter = landmarks[263];

    const centerX = nose.x;
    const centerY = nose.y;

    // Reset track if face disappeared or jumped discontinuously across frame
    const prev = this.samples[this.samples.length - 1];
    if (prev) {
      const dt = timestampMs - prev.timestampMs;
      const jump = Math.hypot(centerX - prev.centerX, centerY - prev.centerY);
      if (dt > MAX_FRAME_GAP_MS || dt < 0 || jump > MAX_POSITION_JUMP) {
        this.reset();
      }
    }

    // 3D depth metric: nose tip Z protrudes toward camera (more negative Z) relative to cheek plane
    const cheekMeanZ = (leftCheek.z + rightCheek.z) * 0.5;
    const interEyeSpan = Math.hypot(rightEyeOuter.x - leftEyeOuter.x, rightEyeOuter.y - leftEyeOuter.y) || 0.1;
    const noseDepthRatio = (cheekMeanZ - nose.z) / interEyeSpan;

    // Blendshape signals (eye blink + subtle facial muscle dynamics)
    const bsMap = new Map<string, number>();
    if (blendshapes) {
      for (const b of blendshapes) {
        bsMap.set(b.categoryName, b.score);
      }
    }

    const blinkL = bsMap.get('eyeBlinkLeft') ?? 0;
    const blinkR = bsMap.get('eyeBlinkRight') ?? 0;
    const avgBlink = (blinkL + blinkR) * 0.5;

    const squint = ((bsMap.get('eyeSquintLeft') ?? 0) + (bsMap.get('eyeSquintRight') ?? 0)) * 0.5;
    const brow = (bsMap.get('browInnerUp') ?? 0) + ((bsMap.get('browOuterUpLeft') ?? 0) + (bsMap.get('browOuterUpRight') ?? 0)) * 0.5;
    const jawAndMouth =
      (bsMap.get('jawOpen') ?? 0) +
      ((bsMap.get('mouthSmileLeft') ?? 0) + (bsMap.get('mouthSmileRight') ?? 0)) * 0.5;
    const expressionEnergy = squint * 0.35 + brow * 0.35 + jawAndMouth * 0.3;

    this.samples.push({
      timestampMs,
      centerX,
      centerY,
      faceWidthRatio: poseAndQuality.faceWidthRatio,
      yawDeg: poseAndQuality.yawDeg,
      pitchDeg: poseAndQuality.pitchDeg,
      noseDepthRatio,
      avgBlink,
      expressionEnergy,
      brightness: poseAndQuality.brightness,
      sharpness: poseAndQuality.sharpness,
    });

    const cutoff = timestampMs - WINDOW_MS;
    while (this.samples.length > 0 && this.samples[0].timestampMs < cutoff) {
      this.samples.shift();
    }

    if (poseAndQuality.qualityIssue) {
      return {
        passed: false,
        score: 0.25,
        blinkDetected: this.everBlinkedInTrack,
        parallaxDetected: false,
        depthValid: noseDepthRatio > 0.16,
        trackedFrames: this.samples.length,
        hint: poseAndQuality.qualityIssue,
      };
    }

    if (this.samples.length < 4) {
      return {
        passed: false,
        score: 0.35,
        blinkDetected: false,
        parallaxDetected: false,
        depthValid: noseDepthRatio > 0.16,
        trackedFrames: this.samples.length,
        hint: 'Verifying liveness — look at camera',
      };
    }

    let minBlink = 1;
    let maxBlink = 0;
    let minExpr = 1;
    let maxExpr = 0;
    let minYaw = 999;
    let maxYaw = -999;
    let minPitch = 999;
    let maxPitch = -999;
    let minScale = 999;
    let maxScale = 0;
    let depthSum = 0;
    let maxInterFrameSpeed = 0;

    for (let i = 0; i < this.samples.length; i++) {
      const s = this.samples[i];
      if (s.avgBlink < minBlink) minBlink = s.avgBlink;
      if (s.avgBlink > maxBlink) maxBlink = s.avgBlink;
      if (s.expressionEnergy < minExpr) minExpr = s.expressionEnergy;
      if (s.expressionEnergy > maxExpr) maxExpr = s.expressionEnergy;
      if (s.yawDeg < minYaw) minYaw = s.yawDeg;
      if (s.yawDeg > maxYaw) maxYaw = s.yawDeg;
      if (s.pitchDeg < minPitch) minPitch = s.pitchDeg;
      if (s.pitchDeg > maxPitch) maxPitch = s.pitchDeg;
      if (s.faceWidthRatio < minScale) minScale = s.faceWidthRatio;
      if (s.faceWidthRatio > maxScale) maxScale = s.faceWidthRatio;
      depthSum += s.noseDepthRatio;

      if (i > 0) {
        const p = this.samples[i - 1];
        const dist = Math.hypot(s.centerX - p.centerX, s.centerY - p.centerY);
        if (dist > maxInterFrameSpeed) maxInterFrameSpeed = dist;
      }
    }

    const meanDepthRatio = depthSum / this.samples.length;
    // Real 3D faces exhibit clear positive nose Z-protrusion relative to cheek plane
    const depthValid = meanDepthRatio >= 0.17 && meanDepthRatio <= 1.25;

    const blinkDelta = maxBlink - minBlink;
    const exprDelta = maxExpr - minExpr;
    const yawSpan = maxYaw - minYaw;
    const pitchSpan = maxPitch - minPitch;
    const relativeScaleSpan = (maxScale - minScale) / Math.max(0.05, minScale);

    if ((maxBlink >= 0.34 && blinkDelta >= 0.15) || blinkDelta >= 0.22) {
      this.everBlinkedInTrack = true;
    }

    // Reject rapid shaking of a printed photo
    const steadyMotion = maxInterFrameSpeed < 0.085;

    // Texture guard against backlit screen glare or washed-out paper print
    const textureValid =
      poseAndQuality.sharpness >= 22 &&
      poseAndQuality.brightness >= 45 &&
      poseAndQuality.brightness <= 232;

    const naturalMicroActivity =
      this.everBlinkedInTrack ||
      blinkDelta >= 0.055 ||
      exprDelta >= 0.038;

    const parallax3D =
      depthValid &&
      steadyMotion &&
      (yawSpan >= 2.2 || pitchSpan >= 1.9 || relativeScaleSpan >= 0.035);

    const strictParallax3D =
      depthValid && steadyMotion && (yawSpan >= 8.5 || pitchSpan >= 7.0);

    let passed = false;
    if (strictness === 'strict') {
      passed = depthValid && textureValid && steadyMotion && (this.everBlinkedInTrack || strictParallax3D);
    } else {
      passed = depthValid && textureValid && steadyMotion && (naturalMicroActivity || parallax3D);
    }

    const depthComponent = depthValid ? 0.38 : 0.05;
    const textureComponent = textureValid ? 0.22 : 0.05;
    const activityComponent = this.everBlinkedInTrack
      ? 0.4
      : Math.min(0.4, blinkDelta * 1.4 + exprDelta * 1.6 + (parallax3D ? 0.22 : 0));
    const score = Number(Math.min(0.99, depthComponent + textureComponent + activityComponent).toFixed(4));

    let hint = 'Live face verified';
    if (!passed) {
      if (!depthValid) {
        hint = '3D depth check failed — face camera directly';
      } else if (!steadyMotion) {
        hint = 'Hold still in front of the scanner';
      } else if (strictness === 'strict') {
        hint = 'Blink naturally or turn head slightly to verify liveness';
      } else {
        hint = 'Blink or move slightly to confirm live presence';
      }
    }

    return {
      passed,
      score,
      blinkDetected: this.everBlinkedInTrack,
      parallaxDetected: parallax3D,
      depthValid,
      trackedFrames: this.samples.length,
      hint,
    };
  }
}
