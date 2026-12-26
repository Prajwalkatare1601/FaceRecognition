import React, { useEffect, useState } from 'react';
import { GymProvider, useGym } from './context/GymContext';
import { ConnectionAndAuthGate } from './components/ConnectionAndAuthGate';
import { AdminDashboard } from './components/AdminDashboard';
import { KioskScanner } from './components/KioskScanner';
import { initFaceEngine } from './lib/faceEngine';

function AppShell(): React.JSX.Element {
  const {
    connectionConfig,
    session,
    authLoading,
    activeGym,
    biometricKeyUnlocked,
    autoStartKiosk,
  } = useGym();

  const [mode, setMode] = useState<'admin' | 'kiosk'>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('mode') === 'kiosk' ? 'kiosk' : 'admin';
  });
  const [hasAutoLaunched, setHasAutoLaunched] = useState<boolean>(false);

  // Pre-warm ML engine in background as soon as vault is unlocked so Kiosk opens instantly
  useEffect(() => {
    if (session && activeGym && biometricKeyUnlocked) {
      void initFaceEngine().catch(() => { });
    }
  }, [session, activeGym, biometricKeyUnlocked]);

  // Automatic Kiosk Camera Startup when dedicated Android Kiosk boot is enabled
  useEffect(() => {
    if (
      !hasAutoLaunched &&
      autoStartKiosk &&
      session &&
      activeGym &&
      biometricKeyUnlocked
    ) {
      setHasAutoLaunched(true);
      setMode('kiosk');
    }
  }, [hasAutoLaunched, autoStartKiosk, session, activeGym, biometricKeyUnlocked]);

  if (authLoading) {
    return (
      <main className="auth-shell">
        <div className="loading-card" role="status">
          Initializing SetMeFit Face…
        </div>
      </main>
    );
  }

  if (!connectionConfig || !session) {
    return <ConnectionAndAuthGate />;
  }

  if (mode === 'kiosk' && activeGym && biometricKeyUnlocked) {
    return <KioskScanner onExitKiosk={() => setMode('admin')} />;
  }

  return <AdminDashboard onLaunchKiosk={() => setMode('kiosk')} />;
}

export default function App(): React.JSX.Element {
  return (
    <GymProvider>
      <AppShell />
    </GymProvider>
  );
}


