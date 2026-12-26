import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import * as ort from 'onnxruntime-web';
import type { DecryptedMemberTemplate } from '../types/database';
import { l2Normalize } from './crypto';
import {
  alignFaceTo112Tensor,
  estimatePoseFromLandmarks,
  type FacePoseAndQuality,
  type Point3D,
} from './faceAlignment';
import type { BlendshapeCategory } from './liveness';

export interface FaceEngineStatus {
  ready: boolean;
  loading: boolean;
  error: string | null;
  delegate: 'GPU' | 'CPU' | null;
  embeddingDim: number;
}

export interface FrameDetectionOutput {
  faceDetected: boolean;
  multipleFaces: boolean;
  landmarks: Point3D[] | null;
  blendshapes: BlendshapeCategory[] | undefined;
  boundingBox: { x: number; y: number; width: number; height: number } | null;
  poseAndQuality: FacePoseAndQuality | null;
  embedding: Float32Array | null;
  alignedDataUrl: string | null;
  inferenceMs: number;
}

export interface GalleryMatchResult {
  matched: boolean;
  memberId: string | null;
  similarity: number;
  secondBestSimilarity: number;
}

let landmarkerInstance: FaceLandmarker | null = null;
let ortSession: ort.InferenceSession | null = null;
let activeDelegate: 'GPU' | 'CPU' | null = null;
let initPromise: Promise<void> | null = null;
let alignCanvas: HTMLCanvasElement | null = null;
let lastVideoTimestamp = -1;

function getAlignCanvas(): HTMLCanvasElement {
  if (!alignCanvas) {
    alignCanvas = document.createElement('canvas');
    alignCanvas.width = 112;
    alignCanvas.height = 112;
  }
  return alignCanvas;
}

export function isFaceEngineReady(): boolean {
  return Boolean(landmarkerInstance && ortSession);
}

export function getFaceEngineDelegate(): 'GPU' | 'CPU' | null {
  return activeDelegate;
}

export async function initFaceEngine(
  onStage?: (stage: string) => void
): Promise<void> {
  if (landmarkerInstance && ortSession) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      onStage?.('Loading MediaPipe 3D + ArcFace ONNX models…');

      ort.env.wasm.wasmPaths = '/wasm/';
      // Single-thread SIMD avoids requiring COOP/COEP SharedArrayBuffer so cross-origin avatars load cleanly
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;

      const loadMediaPipe = async () => {
        const vision = await FilesetResolver.forVisionTasks('/wasm');
        try {
          landmarkerInstance = await FaceLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: '/models/face_landmarker.task',
              delegate: 'GPU',
            },
            runningMode: 'VIDEO',
            numFaces: 2,
            minFaceDetectionConfidence: 0.55,
            minFacePresenceConfidence: 0.55,
            minTrackingConfidence: 0.55,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: false,
          });
          activeDelegate = 'GPU';
        } catch {
          // Automatic CPU fallback for Android WebViews with restricted WebGL2 drivers
          landmarkerInstance = await FaceLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: '/models/face_landmarker.task',
              delegate: 'CPU',
            },
            runningMode: 'VIDEO',
            numFaces: 2,
            minFaceDetectionConfidence: 0.55,
            minFacePresenceConfidence: 0.55,
            minTrackingConfidence: 0.55,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: false,
          });
          activeDelegate = 'CPU';
        }
      };

      const loadOnnx = async () => {
        ortSession = await ort.InferenceSession.create('/models/w600k_mbf.onnx', {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
      };

      await Promise.all([loadMediaPipe(), loadOnnx()]);
      onStage?.('On-device ML engine ready');
    } catch (err) {
      initPromise = null;
      landmarkerInstance = null;
      ortSession = null;
      throw err;
    }
  })();

  return initPromise;
}

export async function processVideoFrame(
  video: HTMLVideoElement,
  computeEmbedding: boolean
): Promise<FrameDetectionOutput> {
  if (!landmarkerInstance || !ortSession) {
    throw new Error('Face engine has not been initialized yet.');
  }

  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height || video.readyState < 2) {
    return {
      faceDetected: false,
      multipleFaces: false,
      landmarks: null,
      blendshapes: undefined,
      boundingBox: null,
      poseAndQuality: null,
      embedding: null,
      alignedDataUrl: null,
      inferenceMs: 0,
    };
  }

  const t0 = performance.now();
  // MediaPipe VIDEO mode requires strictly monotonically increasing timestamps
  let ts = Math.floor(t0);
  if (ts <= lastVideoTimestamp) {
    ts = lastVideoTimestamp + 1;
  }
  lastVideoTimestamp = ts;

  const mpResult = landmarkerInstance.detectForVideo(video, ts);
  const faces = mpResult.faceLandmarks ?? [];

  if (faces.length === 0) {
    return {
      faceDetected: false,
      multipleFaces: false,
      landmarks: null,
      blendshapes: undefined,
      boundingBox: null,
      poseAndQuality: null,
      embedding: null,
      alignedDataUrl: null,
      inferenceMs: performance.now() - t0,
    };
  }

  // Pick the primary (largest / closest) face if 2 people are visible in background
  let primaryIdx = 0;
  let multipleCloseFaces = false;
  if (faces.length > 1) {
    const p0 = estimatePoseFromLandmarks(faces[0], width, height);
    const p1 = estimatePoseFromLandmarks(faces[1], width, height);
    if (p1.faceWidthRatio > p0.faceWidthRatio) {
      primaryIdx = 1;
    }
    const larger = Math.max(p0.faceWidthRatio, p1.faceWidthRatio);
    const smaller = Math.min(p0.faceWidthRatio, p1.faceWidthRatio);
    // Flag crowding only when a second face is nearly as close as the primary person
    if (smaller > larger * 0.68 && smaller > 0.14) {
      multipleCloseFaces = true;
    }
  }

  const landmarks = faces[primaryIdx] as Point3D[];
  const blendshapes = mpResult.faceBlendshapes?.[primaryIdx]?.categories as
    | BlendshapeCategory[]
    | undefined;
  const pose = estimatePoseFromLandmarks(landmarks, width, height);

  if (!computeEmbedding) {
    return {
      faceDetected: true,
      multipleFaces: multipleCloseFaces,
      landmarks,
      blendshapes,
      boundingBox: pose.boundingBox,
      poseAndQuality: {
        yawDeg: pose.yawDeg,
        pitchDeg: pose.pitchDeg,
        rollDeg: pose.rollDeg,
        faceWidthRatio: pose.faceWidthRatio,
        brightness: 128,
        sharpness: 80,
        qualityScore: Math.min(1, pose.faceWidthRatio / 0.24),
        qualityIssue: pose.faceWidthRatio < 0.14 ? 'Step slightly closer to the camera' : null,
      },
      embedding: null,
      alignedDataUrl: null,
      inferenceMs: performance.now() - t0,
    };
  }

  const { nchwTensor, poseAndQuality, alignedDataUrl } = alignFaceTo112Tensor(
    video,
    width,
    height,
    landmarks,
    getAlignCanvas()
  );

  let embedding: Float32Array | null = null;
  if (!poseAndQuality.qualityIssue && !multipleCloseFaces) {
    const inputName = ortSession.inputNames[0];
    const outputName = ortSession.outputNames[0];
    const inputTensor = new ort.Tensor('float32', nchwTensor, [1, 3, 112, 112]);
    const outputs = await ortSession.run({ [inputName]: inputTensor });
    const rawVec = outputs[outputName].data as Float32Array;
    embedding = l2Normalize(new Float32Array(rawVec));
  }

  return {
    faceDetected: true,
    multipleFaces: multipleCloseFaces,
    landmarks,
    blendshapes,
    boundingBox: pose.boundingBox,
    poseAndQuality,
    embedding,
    alignedDataUrl,
    inferenceMs: performance.now() - t0,
  };
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Matches a live 512-D L2-normalized face embedding against decrypted in-memory templates
 * for the active gym. Compares against both multi-pose centroid and individual enrolled poses,
 * enforcing both absolute similarity threshold and top-1 vs top-2 margin.
 */
export function matchEmbeddingAgainstGallery(
  queryEmbedding: Float32Array,
  gallery: readonly DecryptedMemberTemplate[],
  threshold = 0.52
): GalleryMatchResult {
  if (gallery.length === 0) {
    return {
      matched: false,
      memberId: null,
      similarity: 0,
      secondBestSimilarity: 0,
    };
  }

  let bestMemberId: string | null = null;
  let bestScore = -1;
  let secondBestScore = -1;

  for (const item of gallery) {
    let memberScore = cosineSimilarity(queryEmbedding, item.centroid);
    for (const pose of item.poses) {
      const poseSim = cosineSimilarity(queryEmbedding, pose) * 0.985;
      if (poseSim > memberScore) {
        memberScore = poseSim;
      }
    }

    if (memberScore > bestScore) {
      secondBestScore = bestScore;
      bestScore = memberScore;
      bestMemberId = item.memberId;
    } else if (memberScore > secondBestScore) {
      secondBestScore = memberScore;
    }
  }

  const marginOk = gallery.length === 1 || bestScore - secondBestScore >= 0.045;
  const matched = bestScore >= threshold && marginOk && bestMemberId !== null;

  return {
    matched,
    memberId: matched ? bestMemberId : null,
    similarity: Number(Math.max(0, bestScore).toFixed(4)),
    secondBestSimilarity: Number(Math.max(0, secondBestScore).toFixed(4)),
  };
}
