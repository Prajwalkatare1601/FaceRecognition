import React, { useId, useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useGym } from '../context/GymContext';

export function BiometricVaultBar(): React.JSX.Element | null {
  const {
    connectionConfig,
    activeGym,
    biometricKeyUnlocked,
    biometricKeyError,
    unlockBiometricKey,
    lockBiometricKey,
    decryptedGallery,
    templateRowsByMemberId,
    kioskSettings,
  } = useGym();

  const [passphrase, setPassphrase] = useState<string>('');
  const [showPassphrase, setShowPassphrase] = useState<boolean>(false);
  const [persistDevice, setPersistDevice] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);

  const passInputId = useId();
  const persistId = useId();

  if (!activeGym) return null;

  const projectRef = (() => {
    try {
      return connectionConfig?.url ? new URL(connectionConfig.url).hostname.split('.')[0] : 'unknown';
    } catch {
      return 'unknown';
    }
  })();

  const isFirstTimeVault = !kioskSettings?.key_verification_cipher;

  if (biometricKeyUnlocked) {
    return (
      <div className="vault-bar vault-unlocked" role="status">
        <div className="vault-info">
          <ShieldCheck size={20} aria-hidden="true" />
          <div>
            <strong>AES-256-GCM Biometric Vault Unlocked</strong>
            <span className="vault-sub">
              {decryptedGallery.length} of {templateRowsByMemberId.size} encrypted member face
              templates loaded in device RAM (zero plaintext in Supabase).
            </span>
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={lockBiometricKey}>
          <Lock size={15} aria-hidden="true" />
          Lock Key
        </button>
      </div>
    );
  }

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const ok = await unlockBiometricKey(passphrase, persistDevice);
      if (ok) {
        setPassphrase('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="vault-bar vault-locked" aria-label="Biometric Encryption Vault">
      <div className="vault-header">
        <ShieldAlert size={22} aria-hidden="true" />
        <div>
          <strong>
            {isFirstTimeVault
              ? 'Create Gym Biometric Encryption Passphrase'
              : 'Unlock Gym Biometric Encryption Key'}
          </strong>
          <p className="vault-sub">
            {isFirstTimeVault
              ? 'Choose a passphrase (6+ chars) to encrypt all facial templates on-device with AES-256-GCM before storing in Supabase. Use this same passphrase on your Kiosk phone.'
              : 'Enter your Gym Biometric Passphrase to enroll new templates or unlock on-device Kiosk recognition.'}
          </p>
          <p className="vault-sub" style={{ marginTop: 4, opacity: 0.85, fontSize: '0.75rem' }}>
            Gym: <strong>{activeGym.name}</strong> &bull; Project: <code>{projectRef}</code>
            {kioskSettings?.key_fingerprint && (
              <>
                {' '}
                &bull; Key ID: <code>{kioskSettings.key_fingerprint.slice(0, 8)}</code>
              </>
            )}
          </p>
        </div>
      </div>

      <form className="vault-form" onSubmit={handleUnlock}>
        <div className="vault-input-group">
          <label htmlFor={passInputId} className="visually-hidden">
            Gym Biometric Encryption Passphrase
          </label>
          <input
            id={passInputId}
            name="biometric_passphrase"
            type={showPassphrase ? 'text' : 'password'}
            required
            minLength={6}
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={
              isFirstTimeVault
                ? 'Create gym encryption passphrase (min 6 chars)…'
                : 'Enter gym biometric passphrase…'
            }
            autoComplete={isFirstTimeVault ? 'new-password' : 'current-password'}
          />
          <button
            type="button"
            className="btn btn-ghost"
            aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
            aria-pressed={showPassphrase}
            onClick={() => setShowPassphrase((v) => !v)}
          >
            {showPassphrase ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            <KeyRound size={16} aria-hidden="true" />
            {busy ? 'Deriving Key…' : isFirstTimeVault ? 'Initialize Vault' : 'Unlock Vault'}
          </button>
        </div>

        <div className="checkbox-inline">
          <input
            id={persistId}
            name="persist_device"
            type="checkbox"
            checked={persistDevice}
            onChange={(e) => setPersistDevice(e.target.checked)}
          />
          <label htmlFor={persistId}>
            Remember encryption key on this trusted Android / Admin device for unattended Kiosk
            startup
          </label>
        </div>

        {biometricKeyError && (
          <div className="alert-banner alert-danger" role="alert">
            {biometricKeyError}
          </div>
        )}
      </form>
    </section>
  );
}
