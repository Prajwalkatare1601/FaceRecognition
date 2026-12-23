export type CameraPermissionStatus = 'prompt' | 'granted' | 'denied' | 'unsupported' | 'error';

export interface CameraStreamResult {
  stream: MediaStream | null;
  permission: CameraPermissionStatus;
  errorMessage: string | null;
}

/**
 * Requests the front-facing camera with progressive constraint fallbacks
 * for maximum compatibility across Android OEM WebViews and desktop browsers.
 */
export async function startFrontCameraStream(): Promise<CameraStreamResult> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return {
      stream: null,
      permission: 'unsupported',
      errorMessage:
        'Camera API is unavailable. Ensure the app is running over HTTPS, localhost, or Android Capacitor.',
    };
  }

  const constraintLadder: MediaStreamConstraints[] = [
    {
      video: {
        facingMode: { ideal: 'user' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: false,
    },
    {
      video: {
        facingMode: 'user',
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
      audio: false,
    },
    {
      video: true,
      audio: false,
    },
  ];

  let lastErr: unknown = null;
  for (const constraints of constraintLadder) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      return {
        stream,
        permission: 'granted',
        errorMessage: null,
      };
    } catch (err) {
      lastErr = err;
      const domErr = err as DOMException | undefined;
      if (
        domErr?.name === 'NotAllowedError' ||
        domErr?.name === 'PermissionDeniedError' ||
        domErr?.name === 'SecurityError'
      ) {
        return {
          stream: null,
          permission: 'denied',
          errorMessage:
            'Camera permission was denied. Please enable Camera permission in Android App Settings (or browser site settings) and tap Retry.',
        };
      }
    }
  }

  const msg =
    lastErr instanceof Error
      ? lastErr.message
      : 'Unable to open front camera. Check if another app is using the camera.';
  return {
    stream: null,
    permission: 'error',
    errorMessage: msg,
  };
}

export function stopCameraStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop error
    }
  }
}

/**
 * Captures a clean square portrait thumbnail Blob from the live video element
 * for member profile avatar display (not used for biometric matching).
 */
export async function capturePortraitBlob(video: HTMLVideoElement): Promise<Blob | null> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const side = Math.min(vw, vh);
  const sx = (vw - side) * 0.5;
  const sy = (vh - side) * 0.35;

  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 320;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.drawImage(video, sx, Math.max(0, sy), side, side, 0, 0, 320, 320);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.85);
  });
}

export async function requestScreenWakeLock(): Promise<WakeLockSentinel | null> {
  try {
    if ('wakeLock' in navigator && navigator.wakeLock) {
      return await navigator.wakeLock.request('screen');
    }
  } catch {
    // WakeLock may be restricted when tab is hidden
  }
  return null;
}
