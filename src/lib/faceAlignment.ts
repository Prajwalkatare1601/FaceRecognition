/**
 * Canonical 5-Point Umeyama Similarity Alignment & Image Quality Analyzer
 *
 * Maps MediaPipe's 478 3D facial landmarks onto the standard 112x112 ArcFace / MobileFaceNet
 * reference coordinate frame via closed-form 2D least-squares similarity transform
 * (rotation + uniform scale + translation), then normalizes RGB pixels to [-1, 1] NCHW tensor.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

// Standard InsightFace / ArcFace 112x112 5-point canonical destination coordinates
export const ARCFACE_DST_112: readonly [Point2D, Point2D, Point2D, Point2D, Point2D] = [
  { x: 38.2946, y: 51.6963 }, // Viewer-left eye center
  { x: 73.5318, y: 51.5014 }, // Viewer-right eye center
  { x: 56.0252, y: 71.7366 }, // Nose tip
  { x: 41.5493, y: 92.3655 }, // Viewer-left mouth corner
  { x: 70.7299, y: 92.2041 }, // Viewer-right mouth corner
];

export interface SimilarityMatrix2D {
  /** Forward matrix mapping src -> dst:
   *  x' = a * x - b * y + tx
   *  y' = b * x + a * y + ty
   */
  a: number;
  b: number;
  tx: number;
  ty: number;
}

export interface FacePoseAndQuality {
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  faceWidthRatio: number;
  brightness: number; // 0..255
  sharpness: number; // Laplacian variance
  qualityScore: number; // 0..1 composite quality
  qualityIssue: string | null;
}

/**
 * Closed-form 2D similarity transform (no reflection) minimizing
 * sum_i || (s * R * src_i + t) - dst_i ||^2
 */
export function estimateSimilarityTransform2D(
  src: readonly Point2D[],
  dst: readonly Point2D[] = ARCFACE_DST_112
): SimilarityMatrix2D {
  const n = Math.min(src.length, dst.length);
  if (n < 2) {
    throw new Error('At least 2 point pairs are required for similarity alignment.');
  }

  let srcMeanX = 0;
  let srcMeanY = 0;
  let dstMeanX = 0;
  let dstMeanY = 0;

  for (let i = 0; i < n; i++) {
    srcMeanX += src[i].x;
    srcMeanY += src[i].y;
    dstMeanX += dst[i].x;
    dstMeanY += dst[i].y;
  }
  srcMeanX /= n;
  srcMeanY /= n;
  dstMeanX /= n;
  dstMeanY /= n;

  let srcVar = 0;
  let sumDot = 0;
  let sumCross = 0;

  for (let i = 0; i < n; i++) {
    const sx = src[i].x - srcMeanX;
    const sy = src[i].y - srcMeanY;
    const dx = dst[i].x - dstMeanX;
    const dy = dst[i].y - dstMeanY;

    srcVar += sx * sx + sy * sy;
    sumDot += sx * dx + sy * dy;
    sumCross += sx * dy - sy * dx;
  }

  if (srcVar < 1e-8) {
    return { a: 1, b: 0, tx: dstMeanX - srcMeanX, ty: dstMeanY - srcMeanY };
  }

  const a = sumDot / srcVar;
  const b = sumCross / srcVar;
  const tx = dstMeanX - (a * srcMeanX - b * srcMeanY);
  const ty = dstMeanY - (b * srcMeanX + a * srcMeanY);

  return { a, b, tx, ty };
}

/**
 * Extracts the 5 canonical keypoints in pixel space from MediaPipe's 478 normalized landmarks.
 * Orders viewer-left vs viewer-right deterministically so hardware-mirrored vs unmirrored
 * Android front cameras always map to the exact same canonical ArcFace orientation.
 */
export function extractFiveKeypointsFromLandmarks(
  landmarks: readonly Point3D[],
  frameWidth: number,
  frameHeight: number
): [Point2D, Point2D, Point2D, Point2D, Point2D] {
  const toPx = (idx: number): Point2D => ({
    x: landmarks[idx].x * frameWidth,
    y: landmarks[idx].y * frameHeight,
  });

  const midpoint = (p1: Point2D, p2: Point2D): Point2D => ({
    x: (p1.x + p2.x) * 0.5,
    y: (p1.y + p2.y) * 0.5,
  });

  // Use iris center landmarks (468, 473) when present, otherwise eye corner midpoints
  const eyeA =
    landmarks.length >= 474
      ? toPx(468)
      : midpoint(toPx(33), toPx(133));
  const eyeB =
    landmarks.length >= 474
      ? toPx(473)
      : midpoint(toPx(362), toPx(263));

  const noseTip = toPx(1);
  const mouthA = toPx(61);
  const mouthB = toPx(291);

  const leftEye = eyeA.x <= eyeB.x ? eyeA : eyeB;
  const rightEye = eyeA.x <= eyeB.x ? eyeB : eyeA;

  // Project mouth corners along the eye axis so head tilt still pairs left/right mouth accurately
  const eyeVecX = rightEye.x - leftEye.x;
  const eyeVecY = rightEye.y - leftEye.y;
  const projA = (mouthA.x - leftEye.x) * eyeVecX + (mouthA.y - leftEye.y) * eyeVecY;
  const projB = (mouthB.x - leftEye.x) * eyeVecX + (mouthB.y - leftEye.y) * eyeVecY;

  const leftMouth = projA <= projB ? mouthA : mouthB;
  const rightMouth = projA <= projB ? mouthB : mouthA;

  return [leftEye, rightEye, noseTip, leftMouth, rightMouth];
}

export function estimatePoseFromLandmarks(
  landmarks: readonly Point3D[],
  frameWidth: number,
  frameHeight: number
): { yawDeg: number; pitchDeg: number; rollDeg: number; faceWidthRatio: number; boundingBox: { x: number; y: number; width: number; height: number } } {
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;

  for (let i = 0; i < landmarks.length; i++) {
    const lm = landmarks[i];
    if (lm.x < minX) minX = lm.x;
    if (lm.x > maxX) maxX = lm.x;
    if (lm.y < minY) minY = lm.y;
    if (lm.y > maxY) maxY = lm.y;
  }

  const faceWidthPx = (maxX - minX) * frameWidth;
  const faceHeightPx = (maxY - minY) * frameHeight;
  const faceWidthRatio = (maxX - minX);

  const [leftEye, rightEye, nose] = extractFiveKeypointsFromLandmarks(
    landmarks,
    frameWidth,
    frameHeight
  );

  const rollRad = Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x);
  const rollDeg = (rollRad * 180) / Math.PI;

  const eyeMidX = (leftEye.x + rightEye.x) * 0.5;
  const eyeMidY = (leftEye.y + rightEye.y) * 0.5;
  const interEyeDist = Math.hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y) || 1;

  // Horizontal nose offset relative to eye midpoint estimates yaw angle
  const yawRatio = (nose.x - eyeMidX) / (interEyeDist * 0.5);
  const yawDeg = Math.max(-60, Math.min(60, yawRatio * 42));

  // Vertical nose distance relative to eye-to-chin span estimates pitch
  const chinY = landmarks[152].y * frameHeight;
  const eyeToChin = Math.max(1, chinY - eyeMidY);
  const noseVerticalRatio = (nose.y - eyeMidY) / eyeToChin; // neutral ~ 0.36
  const pitchDeg = Math.max(-45, Math.min(45, (noseVerticalRatio - 0.36) * 140));

  return {
    yawDeg,
    pitchDeg,
    rollDeg,
    faceWidthRatio,
    boundingBox: {
      x: Math.max(0, minX * frameWidth),
      y: Math.max(0, minY * frameHeight),
      width: Math.min(frameWidth, faceWidthPx),
      height: Math.min(frameHeight, faceHeightPx),
    },
  };
}

/**
 * Warps the detected face onto a 112x112 offscreen canvas using the 5-point similarity matrix,
 * evaluates image luminance and Laplacian sharpness, and returns a [1, 3, 112, 112] NCHW Float32Array.
 */
export function alignFaceTo112Tensor(
  source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap,
  frameWidth: number,
  frameHeight: number,
  landmarks: readonly Point3D[],
  workCanvas: HTMLCanvasElement
): {
  nchwTensor: Float32Array;
  poseAndQuality: FacePoseAndQuality;
  alignedDataUrl: string;
} {
  workCanvas.width = 112;
  workCanvas.height = 112;
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('2D canvas context unavailable for face alignment.');
  }

  const fivePts = extractFiveKeypointsFromLandmarks(landmarks, frameWidth, frameHeight);
  const sim = estimateSimilarityTransform2D(fivePts, ARCFACE_DST_112);

  ctx.save();
  ctx.clearRect(0, 0, 112, 112);
  // Canvas setTransform(a, b, c, d, e, f):
  // x' = a*x + c*y + e  => c = -sim.b
  // y' = b*x + d*y + f  => b = sim.b, d = sim.a
  ctx.setTransform(sim.a, sim.b, -sim.b, sim.a, sim.tx, sim.ty);
  ctx.drawImage(source, 0, 0);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, 112, 112);
  const rgba = imgData.data;
  const pixelCount = 112 * 112;
  const nchw = new Float32Array(3 * pixelCount);
  const gray = new Float32Array(pixelCount);

  let lumSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];

    // Standard InsightFace MobileFaceNet RGB normalization: (pixel - 127.5) / 127.5
    nchw[i] = (r - 127.5) / 127.5;
    nchw[pixelCount + i] = (g - 127.5) / 127.5;
    nchw[2 * pixelCount + i] = (b - 127.5) / 127.5;

    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    gray[i] = l;
    lumSum += l;
  }

  const brightness = lumSum / pixelCount;

  // 3x3 Laplacian variance on interior face region (16..96) for blur & texture check
  let lapSum = 0;
  let lapSqSum = 0;
  let lapN = 0;
  for (let y = 16; y < 96; y++) {
    for (let x = 16; x < 96; x++) {
      const idx = y * 112 + x;
      const lap =
        gray[idx - 112] +
        gray[idx + 112] +
        gray[idx - 1] +
        gray[idx + 1] -
        4 * gray[idx];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapN++;
    }
  }
  const lapMean = lapSum / lapN;
  const sharpness = Math.max(0, lapSqSum / lapN - lapMean * lapMean);

  const pose = estimatePoseFromLandmarks(landmarks, frameWidth, frameHeight);

  let qualityIssue: string | null = null;
  if (pose.faceWidthRatio < 0.14) {
    qualityIssue = 'Step slightly closer to the camera';
  } else if (brightness < 42) {
    qualityIssue = 'Low lighting — face light source';
  } else if (brightness > 238) {
    qualityIssue = 'Strong glare detected — adjust angle';
  } else if (sharpness < 18) {
    qualityIssue = 'Hold steady — image slightly blurry';
  } else if (Math.abs(pose.rollDeg) > 28) {
    qualityIssue = 'Keep head level';
  }

  const sizeFactor = Math.min(1, pose.faceWidthRatio / 0.25);
  const lightFactor = brightness >= 55 && brightness <= 215 ? 1 : 0.65;
  const sharpFactor = Math.min(1, sharpness / 90);
  const qualityScore = Number((0.35 * sizeFactor + 0.3 * lightFactor + 0.35 * sharpFactor).toFixed(4));

  return {
    nchwTensor: nchw,
    poseAndQuality: {
      yawDeg: pose.yawDeg,
      pitchDeg: pose.pitchDeg,
      rollDeg: pose.rollDeg,
      faceWidthRatio: pose.faceWidthRatio,
      brightness,
      sharpness,
      qualityScore,
      qualityIssue,
    },
    alignedDataUrl: workCanvas.toDataURL('image/jpeg', 0.82),
  };
}
