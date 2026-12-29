import React, { useId, useState } from 'react';
import { Database, Eye, EyeOff, Lock } from 'lucide-react';
import { useGym } from '../context/GymContext';
import { getSupabaseClient, validateSupabaseConfigInput } from '../lib/supabase';
import { BrandLogo } from './BrandLogo';
import { ThemeToggle } from './ThemeToggle';

export function ConnectionAndAuthGate(): React.JSX.Element {
  const { connectionConfig, configureConnection, disconnectConnection } = useGym();

  // Connection setup state
  const [urlInput, setUrlInput] = useState<string>(connectionConfig?.url ?? '');
  const [keyInput, setKeyInput] = useState<string>('');
  const [connError, setConnError] = useState<string | null>(null);

  // Auth form state
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authMessage, setAuthMessage] = useState<{ type: 'error' | 'info'; text: string } | null>(
    null
  );

  const formHeadingId = useId();
  const urlId = useId();
  const keyId = useId();
  const emailId = useId();
  const passId = useId();

  const handleSaveConnection = (e: React.FormEvent) => {
    e.preventDefault();
    const validationErr = validateSupabaseConfigInput(urlInput, keyInput);
    if (validationErr) {
      setConnError(validationErr);
      return;
    }
    try {
      configureConnection(urlInput, keyInput);
      setConnError(null);
    } catch (err) {
      setConnError(err instanceof Error ? err.message : 'Invalid Supabase configuration.');
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const supabase = getSupabaseClient();
    if (!supabase) return;

    setAuthBusy(true);
    setAuthMessage(null);

    try {
      if (authMode === 'signin') {
        const { error } = await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        });
        if (error) throw error;
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
        });
        if (error) throw error;
        if (!data.session) {
          setAuthMessage({
            type: 'info',
            text: 'Account created! Check your email to confirm (or disable Confirm Email in Supabase Auth -> Providers -> Email for instant test sign-in).',
          });
        }
      }
    } catch (err) {
      setAuthMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Authentication failed.',
      });
    } finally {
      setAuthBusy(false);
    }
  };

  if (!connectionConfig) {
    return (
      <main className="auth-shell">
        <div className="auth-floating-controls">
          <ThemeToggle />
        </div>
        <section className="auth-card" aria-labelledby={formHeadingId}>
          <div className="auth-brand-header">
            <div className="brand-badge">
              <BrandLogo size={20} />
              <span>Zealeye</span>
            </div>
            <span className="auth-brand-tagline">Intelligent AI-Powered Attendance</span>
          </div>
          <h1 id={formHeadingId}>Connect Workspace Database</h1>
          <p className="muted-copy">
            Enter your Supabase Project URL and Publishable / Anon key to connect Zealeye to your
            organization database.
          </p>

          <form onSubmit={handleSaveConnection} method="post" aria-labelledby={formHeadingId}>
            <div className="field">
              <label htmlFor={urlId}>
                Supabase Project URL <span aria-hidden="true">*</span>
              </label>
              <input
                id={urlId}
                name="supabase_url"
                type="url"
                required
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (connError) setConnError(null);
                }}
                placeholder="https://your-project-ref.supabase.co"
                autoComplete="url"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
              />
            </div>

            <div className="field">
              <label htmlFor={keyId}>
                Publishable or Anon Key <span aria-hidden="true">*</span>
              </label>
              <input
                id={keyId}
                name="supabase_publishable_key"
                type="text"
                required
                value={keyInput}
                onChange={(e) => {
                  setKeyInput(e.target.value);
                  if (connError) setConnError(null);
                }}
                placeholder="sb_publishable_... or eyJ..."
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="done"
              />
              <span className="field-hint">
                Never enter a <code>service_role</code> or <code>sb_secret_</code> key — the app
                strictly blocks privileged keys.
              </span>
            </div>

            {connError && (
              <div className="alert-banner alert-danger" role="alert">
                {connError}
              </div>
            )}

            <button type="submit" className="btn btn-primary btn-block">
              <Database size={18} aria-hidden="true" />
              Save &amp; Connect Supabase
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="auth-shell">
      <div className="auth-floating-controls">
        <ThemeToggle />
      </div>
      <section className="auth-card" aria-labelledby={formHeadingId}>
        <div className="brand-row">
          <div className="auth-brand-header">
            <div className="brand-badge">
              <BrandLogo size={20} />
              <span>Zealeye</span>
            </div>
            <span className="auth-brand-tagline">Intelligent AI-Powered Attendance</span>
          </div>
          {connectionConfig.source === 'device' && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={disconnectConnection}
            >
              Change Project
            </button>
          )}
        </div>

        <h1 id={formHeadingId}>
          {authMode === 'signin' ? 'Sign In to Zealeye' : 'Create Admin Account'}
        </h1>
        <p className="muted-copy">
          Connected to <code>{new URL(connectionConfig.url).host}</code>. Sign in with your
          administrator credentials to manage attendance and launch Kiosk mode.
        </p>

        <div className="segmented-tabs" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={authMode === 'signin'}
            className={authMode === 'signin' ? 'seg-tab active' : 'seg-tab'}
            onClick={() => {
              setAuthMode('signin');
              setAuthMessage(null);
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={authMode === 'signup'}
            className={authMode === 'signup' ? 'seg-tab active' : 'seg-tab'}
            onClick={() => {
              setAuthMode('signup');
              setAuthMessage(null);
            }}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleAuthSubmit} method="post" aria-labelledby={formHeadingId}>
          <div className="field">
            <label htmlFor={emailId}>
              Admin Email <span aria-hidden="true">*</span>
            </label>
            <input
              id={emailId}
              name="email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="username"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
            />
          </div>

          <div className="field">
            <div className="label-row">
              <label htmlFor={passId}>
                Password <span aria-hidden="true">*</span>
              </label>
              <button
                type="button"
                className="btn-inline-toggle"
                aria-pressed={showPassword}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((s) => !s)}
              >
                {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                <span>{showPassword ? 'Hide' : 'Show'}</span>
              </button>
            </div>
            <input
              id={passId}
              name="password"
              type={showPassword ? 'text' : 'password'}
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={authMode === 'signin' ? 'current-password' : 'new-password'}
              enterKeyHint="done"
            />
            <span className="field-hint">Minimum 6 characters.</span>
          </div>

          {authMessage && (
            <div
              className={
                authMessage.type === 'error'
                  ? 'alert-banner alert-danger'
                  : 'alert-banner alert-info'
              }
              role="status"
              aria-live="polite"
            >
              {authMessage.text}
            </div>
          )}

          <button type="submit" className="btn btn-primary btn-block" disabled={authBusy}>
            <Lock size={18} aria-hidden="true" />
            {authBusy
              ? 'Authenticating…'
              : authMode === 'signin'
                ? 'Sign In to Console'
                : 'Create Admin Account'}
          </button>
        </form>
      </section>
    </main>
  );
}
