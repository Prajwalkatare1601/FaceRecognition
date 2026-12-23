let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  try {
    if (!audioCtx) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        audioCtx = new Ctx();
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      void audioCtx.resume();
    }
    return audioCtx;
  } catch {
    return null;
  }
}

function playTone(freq: number, startOffset: number, duration: number, type: OscillatorType, gainVal = 0.12): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, ctx.currentTime + startOffset);

  gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
  gain.gain.exponentialRampToValueAtTime(gainVal, ctx.currentTime + startOffset + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + startOffset + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(ctx.currentTime + startOffset);
  osc.stop(ctx.currentTime + startOffset + duration + 0.02);
}

export function playKioskFeedbackSound(kind: 'success' | 'duplicate' | 'warning'): void {
  if (kind === 'success') {
    playTone(587.33, 0, 0.14, 'sine', 0.14); // D5
    playTone(880.0, 0.11, 0.24, 'sine', 0.16); // A5
  } else if (kind === 'duplicate') {
    playTone(523.25, 0, 0.12, 'triangle', 0.11);
    playTone(659.25, 0.12, 0.16, 'triangle', 0.11);
  } else {
    playTone(311.13, 0, 0.16, 'sawtooth', 0.09);
    playTone(233.08, 0.16, 0.24, 'sawtooth', 0.09);
  }
}
