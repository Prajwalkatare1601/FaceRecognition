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
    autoStartKiosk,
  } = useGym();

  const [mode, setMode] = useState<'admin' | 'kiosk'>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('mode') === 'kiosk' ? 'kiosk' : 'admin';
  });
  const [hasAutoLaunched, setHasAutoLaunched] = useState<boolean>(false);

  // Pre-warm ML engine in background as soon as gym is active so Kiosk opens instantly
  useEffect(() => {
    if (session && activeGym) {
      void initFaceEngine().catch(() => { });
    }
  }, [session, activeGym]);

  // Reset kiosk mode state when user signs out
  useEffect(() => {
    if (!session) {
      setMode('admin');
      setHasAutoLaunched(false);
    }
  }, [session]);

  // Automatic Kiosk Camera Startup when dedicated Android Kiosk boot is enabled
  useEffect(() => {
    if (
      !hasAutoLaunched &&
      autoStartKiosk &&
      session &&
      activeGym
    ) {
      setHasAutoLaunched(true);
      setMode('kiosk');
    }
  }, [hasAutoLaunched, autoStartKiosk, session, activeGym]);

  if (authLoading) {
    return (
      <main className="auth-shell">
        <div className="loading-card" role="status">
          Initializing Zealeye…
        </div>
      </main>
    );
  }

  if (!connectionConfig || !session) {
    return <ConnectionAndAuthGate />;
  }

  if (mode === 'kiosk' && activeGym) {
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


