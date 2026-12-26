/**
 * Zero-Knowledge Client-Side Biometric Cryptography
 *
 * - Biometric embeddings are encrypted on-device with AES-256-GCM before upload.
 * - Keys are derived locally via PBKDF2-HMAC-SHA256 (210,000 iterations).
 * - Additional Authenticated Data (AAD) cryptographically binds each template ciphertext
 *   to its exact `gym_id` and `member_id` to prevent cross-member / cross-gym swapping.
 * - Neither raw embeddings nor encryption keys are ever sent to Supabase.
 */

const PBKDF2_ITERATIONS = 210_000;
const PIN_PBKDF2_ITERATIONS = 100_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedTemplatePayload {
  encrypted_embedding: string;
  encryption_iv: string;
  encryption_salt: string;
  key_fingerprint: string;
}

interface SerializedBiometricVectorPack {
  v: 1;
  dim: number;
  centroid: number[];
  poses: number[][];
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importPassphraseMaterial(passphrase: string): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      'Web Crypto API (crypto.subtle) is unavailable on this URL. Open the app via http://localhost (or HTTPS / Android APK) instead of a plain http://192.168.x.x LAN address.'
    );
  }
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase.normalize('NFKC')),
    { name: 'PBKDF2' },
    false,
    ['deriveKey', 'deriveBits']
  );
}

async function deriveAesGcmKey(
  passphrase: string,
  gymId: string,
  salt: Uint8Array
): Promise<CryptoKey> {
  const baseKey = await importPassphraseMaterial(passphrase);
  const domainSalt = new Uint8Array(salt.length + gymId.length + 16);
  const prefix = encoder.encode(`smf-bio:${gymId}:`);
  const combinedSalt = new Uint8Array(prefix.length + salt.length);
  combinedSalt.set(prefix, 0);
  combinedSalt.set(salt, prefix.length);
  void domainSalt;

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: combinedSalt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function computeKeyFingerprint(passphrase: string, gymId: string): Promise<string> {
  const baseKey = await importPassphraseMaterial(passphrase);
  const fpSalt = encoder.encode(`smf-key-fp-v1:${gymId}`);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fpSalt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    128
  );
  const arr = new Uint8Array(bits);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / norm;
  }
  return out;
}

export function computeNormalizedCentroid(poses: Float32Array[]): Float32Array {
  if (poses.length === 0) {
    throw new Error('At least one embedding vector is required.');
  }
  const dim = poses[0].length;
  const sum = new Float32Array(dim);
  for (const pose of poses) {
    if (pose.length !== dim) {
      throw new Error('Inconsistent embedding vector dimensions.');
    }
    const normPose = l2Normalize(pose);
    for (let i = 0; i < dim; i++) {
      sum[i] += normPose[i];
    }
  }
  return l2Normalize(sum);
}

export async function encryptBiometricTemplate(params: {
  poses: Float32Array[];
  passphrase: string;
  gymId: string;
  memberId: string;
}): Promise<EncryptedTemplatePayload> {
  const { poses, passphrase, gymId, memberId } = params;
  if (!passphrase || passphrase.trim().length < 6) {
    throw new Error('Biometric encryption passphrase must be at least 6 characters.');
  }

  const normalizedPoses = poses.map((p) => l2Normalize(p));
  const centroid = computeNormalizedCentroid(normalizedPoses);

  const pack: SerializedBiometricVectorPack = {
    v: 1,
    dim: centroid.length,
    centroid: Array.from(centroid, (v) => Number(v.toFixed(6))),
    poses: normalizedPoses.map((p) => Array.from(p, (v) => Number(v.toFixed(6)))),
  };

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesGcmKey(passphrase, gymId, salt);
  const aad = encoder.encode(`gym:${gymId}:member:${memberId}`);

  const plaintext = encoder.encode(JSON.stringify(pack));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
    },
    key,
    plaintext
  );

  const keyFingerprint = await computeKeyFingerprint(passphrase, gymId);

  return {
    encrypted_embedding: bytesToBase64(new Uint8Array(ciphertext)),
    encryption_iv: bytesToBase64(iv),
    encryption_salt: bytesToBase64(salt),
    key_fingerprint: keyFingerprint,
  };
}

export async function decryptBiometricTemplate(params: {
  encryptedEmbedding: string;
  encryptionIv: string;
  encryptionSalt: string;
  passphrase: string;
  gymId: string;
  memberId: string;
}): Promise<{ centroid: Float32Array; poses: Float32Array[] }> {
  const { encryptedEmbedding, encryptionIv, encryptionSalt, passphrase, gymId, memberId } = params;
  const salt = base64ToBytes(encryptionSalt);
  const iv = base64ToBytes(encryptionIv);
  const ciphertext = base64ToBytes(encryptedEmbedding);
  const key = await deriveAesGcmKey(passphrase, gymId, salt);
  const aad = encoder.encode(`gym:${gymId}:member:${memberId}`);

  const decryptedBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
    },
    key,
    ciphertext
  );

  const parsed = JSON.parse(decoder.decode(decryptedBuffer)) as SerializedBiometricVectorPack;
  if (parsed.v !== 1 || !Array.isArray(parsed.centroid)) {
    throw new Error('Unsupported biometric template format.');
  }

  return {
    centroid: l2Normalize(new Float32Array(parsed.centroid)),
    poses: (parsed.poses ?? [parsed.centroid]).map((arr) => l2Normalize(new Float32Array(arr))),
  };
}

export async function createKeyVerificationSentinel(
  passphrase: string,
  gymId: string
): Promise<{
  cipher: string;
  iv: string;
  salt: string;
  fingerprint: string;
}> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesGcmKey(passphrase, gymId, salt);
  const aad = encoder.encode(`gym-sentinel:${gymId}`);
  const expectedText = `SETMEFIT_KEY_OK:${gymId}`;

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    encoder.encode(expectedText)
  );
  const fingerprint = await computeKeyFingerprint(passphrase, gymId);

  return {
    cipher: bytesToBase64(new Uint8Array(ciphertext)),
    iv: bytesToBase64(iv),
    salt: bytesToBase64(salt),
    fingerprint,
  };
}

export async function verifyKeyAgainstSentinel(params: {
  passphrase: string;
  gymId: string;
  cipher: string;
  iv: string;
  salt: string;
}): Promise<boolean> {
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      'Web Crypto API (crypto.subtle) is unavailable on this URL. Open the app via http://localhost (or HTTPS / Android APK) instead of a plain http://192.168.x.x LAN address.'
    );
  }
  try {
    const key = await deriveAesGcmKey(params.passphrase, params.gymId, base64ToBytes(params.salt));
    const aad = encoder.encode(`gym-sentinel:${params.gymId}`);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(params.iv), additionalData: aad },
      key,
      base64ToBytes(params.cipher)
    );
    return decoder.decode(plain) === `SETMEFIT_KEY_OK:${params.gymId}`;
  } catch {
    return false;
  }
}

export async function hashPinCode(pin: string, scopeId: string): Promise<string> {
  const baseKey = await importPassphraseMaterial(pin.trim());
  const salt = encoder.encode(`smf-pin-v1:${scopeId}`);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: PIN_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
}
