import { describe, expect, it } from 'vitest';
import {
  createKeyVerificationSentinel,
  decryptBiometricTemplate,
  encryptBiometricTemplate,
  l2Normalize,
  verifyKeyAgainstSentinel,
} from '../lib/crypto';
import {
  ARCFACE_DST_112,
  estimatePoseFromLandmarks,
  estimateSimilarityTransform2D,
  type Point2D,
  type Point3D,
} from '../lib/faceAlignment';
import { matchEmbeddingAgainstGallery } from '../lib/faceEngine';
import { LivenessTracker } from '../lib/liveness';
import { validateSupabaseConfigInput } from '../lib/supabase';
import type { DecryptedMemberTemplate } from '../types/database';

function mulberry32(a: number): () => number {
  return function () {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSyntheticEmbedding(personSeed: number, poseNoise = 0, poseId = 0): Float32Array {
  const rngPerson = mulberry32(personSeed * 104729 + 17);
  const rngPose = mulberry32(personSeed * 7919 + poseId * 997 + 31);
  const arr = new Float32Array(512);
  for (let i = 0; i < 512; i++) {
    const base = rngPerson() * 2 - 1;
    const jitter = poseNoise > 0 ? (rngPose() * 2 - 1) * poseNoise : 0;
    arr[i] = base + jitter;
  }
  return l2Normalize(arr);
}

describe('SetMeFit Face — Security, Alignment, Liveness & 10-Member Gallery Matching', () => {
  it('blocks service_role and sb_secret_ credentials from ever being configured on client/kiosk', () => {
    expect(
      validateSupabaseConfigInput('https://test.supabase.co', 'sb_secret_123456789')
    ).toContain('Security block');

    const fakeServiceJwt =
      'eyJhbGciOiJIUzI1NiJ9.' +
      btoa(JSON.stringify({ role: 'service_role', iss: 'supabase' })) +
      '.sig';
    expect(validateSupabaseConfigInput('https://test.supabase.co', fakeServiceJwt)).toContain(
      'Security block'
    );

    expect(
      validateSupabaseConfigInput('https://test.supabase.co', 'sb_publishable_valid_key')
    ).toBeNull();
  });

  it('encrypts 512-D biometric embeddings with AES-256-GCM and enforces gym_id + member_id AAD binding', async () => {
    const gymId = '11111111-2222-3333-4444-555555555555';
    const memberId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const passphrase = 'correct-horse-battery-gym';

    const pose1 = makeSyntheticEmbedding(1);
    const pose2 = makeSyntheticEmbedding(1, 0.08);
    const pose3 = makeSyntheticEmbedding(1, -0.06);

    const encrypted = await encryptBiometricTemplate({
      poses: [pose1, pose2, pose3],
      passphrase,
      gymId,
      memberId,
    });

    // Ensure ciphertext never leaks raw float values
    expect(encrypted.encrypted_embedding).not.toContain(pose1[0].toFixed(4));

    const decrypted = await decryptBiometricTemplate({
      encryptedEmbedding: encrypted.encrypted_embedding,
      encryptionIv: encrypted.encryption_iv,
      encryptionSalt: encrypted.encryption_salt,
      passphrase,
      gymId,
      memberId,
    });

    expect(decrypted.centroid.length).toBe(512);
    expect(decrypted.poses.length).toBe(3);

    // Tampering check: swapping template ciphertext to a different member_id or gym_id MUST fail AES-GCM AAD verification
    await expect(
      decryptBiometricTemplate({
        encryptedEmbedding: encrypted.encrypted_embedding,
        encryptionIv: encrypted.encryption_iv,
        encryptionSalt: encrypted.encryption_salt,
        passphrase,
        gymId,
        memberId: '99999999-bbbb-cccc-dddd-eeeeeeeeeeee',
      })
    ).rejects.toThrow();

    // Sentinel verification check
    const sentinel = await createKeyVerificationSentinel(passphrase, gymId);
    expect(
      await verifyKeyAgainstSentinel({
        passphrase,
        gymId,
        cipher: sentinel.cipher,
        iv: sentinel.iv,
        salt: sentinel.salt,
      })
    ).toBe(true);
    expect(
      await verifyKeyAgainstSentinel({
        passphrase: 'wrong-passphrase',
        gymId,
        cipher: sentinel.cipher,
        iv: sentinel.iv,
        salt: sentinel.salt,
      })
    ).toBe(false);
  });

  it('recovers exact 2D Umeyama similarity alignment onto canonical 112x112 ArcFace coordinates', () => {
    // Take ARCFACE_DST_112 and apply an inverse rotation + scale + translation to synthesize unaligned camera landmarks
    const angle = (14 * Math.PI) / 180;
    const scale = 2.4;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    const src: Point2D[] = ARCFACE_DST_112.map((p) => ({
      x: scale * (cos * p.x - sin * p.y) + 210,
      y: scale * (sin * p.x + cos * p.y) + 145,
    }));

    const sim = estimateSimilarityTransform2D(src, ARCFACE_DST_112);

    for (let i = 0; i < src.length; i++) {
      const mappedX = sim.a * src[i].x - sim.b * src[i].y + sim.tx;
      const mappedY = sim.b * src[i].x + sim.a * src[i].y + sim.ty;
      expect(mappedX).toBeCloseTo(ARCFACE_DST_112[i].x, 3);
      expect(mappedY).toBeCloseTo(ARCFACE_DST_112[i].y, 3);
    }
  });

  it('accurately identifies each of 10 enrolled gym members and rejects unregistered faces', () => {
    const gallery: DecryptedMemberTemplate[] = [];
    for (let m = 1; m <= 10; m++) {
      const p1 = makeSyntheticEmbedding(m, 0.08, 1);
      const p2 = makeSyntheticEmbedding(m, 0.08, 2);
      const p3 = makeSyntheticEmbedding(m, 0.08, 3);
      gallery.push({
        memberId: `member-${m}`,
        gymId: 'gym-1',
        centroid: p1,
        poses: [p1, p2, p3],
        sampleCount: 3,
        updatedAt: new Date().toISOString(),
      });
    }

    // Query each of the 10 enrolled members with natural pose variation
    for (let m = 1; m <= 10; m++) {
      const liveProbe = makeSyntheticEmbedding(m, 0.25, 9);
      const match = matchEmbeddingAgainstGallery(liveProbe, gallery, 0.52);
      expect(match.matched).toBe(true);
      expect(match.memberId).toBe(`member-${m}`);
      expect(match.similarity).toBeGreaterThan(0.85);
    }

    // Query an unregistered stranger
    const strangerProbe = makeSyntheticEmbedding(99, 0.1, 4);
    const strangerMatch = matchEmbeddingAgainstGallery(strangerProbe, gallery, 0.52);
    expect(strangerMatch.matched).toBe(false);
    expect(strangerMatch.memberId).toBeNull();
  });

  it('rejects static flat photo spoofing and passes genuine 3D live face with blink dynamics', () => {
    const tracker = new LivenessTracker();

    const makeLandmarks = (noseZ: number) => {
      const lms = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
      lms[1] = { x: 0.5, y: 0.52, z: noseZ }; // nose tip
      lms[33] = { x: 0.4, y: 0.45, z: -0.01 }; // left eye outer
      lms[263] = { x: 0.6, y: 0.45, z: -0.01 }; // right eye outer
      lms[234] = { x: 0.35, y: 0.52, z: 0.02 }; // left cheek
      lms[454] = { x: 0.65, y: 0.52, z: 0.02 }; // right cheek
      return lms;
    };

    const goodQuality = {
      yawDeg: 0,
      pitchDeg: 0,
      rollDeg: 0,
      faceWidthRatio: 0.25,
      brightness: 130,
      sharpness: 95,
      qualityScore: 0.9,
      qualityIssue: null,
    };

    // 1. Static motionless photo across 6 frames -> MUST NOT PASS
    for (let f = 0; f < 6; f++) {
      const res = tracker.evaluate({
        timestampMs: 1000 + f * 100,
        landmarks: makeLandmarks(-0.045),
        blendshapes: [
          { categoryName: 'eyeBlinkLeft', score: 0.05 },
          { categoryName: 'eyeBlinkRight', score: 0.05 },
        ],
        poseAndQuality: goodQuality,
        strictness: 'standard',
      });
      expect(res.passed).toBe(false);
    }

    // 2. Natural live blink occurs -> PASSES both standard and strict liveness
    const blinkPeak = tracker.evaluate({
      timestampMs: 1700,
      landmarks: makeLandmarks(-0.048),
      blendshapes: [
        { categoryName: 'eyeBlinkLeft', score: 0.48 },
        { categoryName: 'eyeBlinkRight', score: 0.46 },
      ],
      poseAndQuality: goodQuality,
      strictness: 'strict',
    });
    expect(blinkPeak.passed).toBe(true);
    expect(blinkPeak.blinkDetected).toBe(true);
  });

  it('distinguishes signed LEFT vs RIGHT 3D head yaw accurately regardless of iris eye gaze', () => {
    function buildRotatedSkullLandmarks(yawDegInput: number, oppositeEyeGazeShift = 0): Point3D[] {
      const rad = (yawDegInput * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      // Rotate 3D skull point (X right in raw frame, Z away from camera)
      // Convention: yawDegInput < 0 = user turns head LEFT => nose moves toward +X (viewer-right in raw frame)
      // and viewer-left cheek (234, X < 0) moves closer to camera (negative Z).
      const rot = (hx: number, hy: number, hz: number): Point3D => {
        const theta = -rad; // turning left (yaw < 0) => theta > 0 rotates nose (hz < 0) toward +X
        const rx = hx * Math.cos(theta) - hz * Math.sin(theta);
        const rz = hx * Math.sin(theta) + hz * Math.cos(theta);
        void cos;
        void sin;
        return { x: 0.5 + rx, y: 0.5 + hy, z: rz };
      };

      const lms: Point3D[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
      lms[234] = rot(-0.16, 0.02, 0.02); // subject right cheek (viewer-left raw)
      lms[454] = rot(0.16, 0.02, 0.02);  // subject left cheek (viewer-right raw)
      lms[1] = rot(0, 0.01, -0.11);      // nose tip protruding toward camera
      lms[33] = rot(-0.09, -0.05, -0.04);
      lms[133] = rot(-0.04, -0.05, -0.04);
      lms[362] = rot(0.04, -0.05, -0.04);
      lms[263] = rot(0.09, -0.05, -0.04);
      lms[61] = rot(-0.06, 0.09, -0.05);
      lms[291] = rot(0.06, 0.09, -0.05);
      lms[10] = rot(0, -0.16, -0.02);    // forehead
      lms[152] = rot(0, 0.17, -0.02);    // chin

      // Shift irises (468, 473) back toward camera to simulate keeping eyes on screen while turning head
      lms[468] = { ...lms[33], x: (lms[33].x + lms[133].x) * 0.5 + oppositeEyeGazeShift };
      lms[473] = { ...lms[362], x: (lms[362].x + lms[263].x) * 0.5 + oppositeEyeGazeShift };
      return lms;
    }

    const straight = estimatePoseFromLandmarks(buildRotatedSkullLandmarks(0), 640, 480);
    const leftTurn = estimatePoseFromLandmarks(buildRotatedSkullLandmarks(-20, -0.02), 640, 480);
    const rightTurn = estimatePoseFromLandmarks(buildRotatedSkullLandmarks(20, 0.02), 640, 480);

    expect(Math.abs(straight.yawDeg)).toBeLessThan(3);
    expect(leftTurn.yawDeg).toBeLessThan(-14);
    expect(rightTurn.yawDeg).toBeGreaterThan(14);
  });
});
