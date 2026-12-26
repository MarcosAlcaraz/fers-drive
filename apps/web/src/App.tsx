import type { InstanceInfo } from '@fers-drive/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router';
import { AuthProvider, useAuth } from './auth/AuthContext';
import type * as flows from './auth/flows';
import { FALLBACK_INSTANCE, applyBrand, fetchInstance } from './brand';
import { Credits } from './components/Credits';
import { Spinner } from './components/Form';
import { Header, PublicHeader } from './components/Header';
import { Drive } from './drive/Drive';
import { SearchProvider } from './drive/search';
import { endDriveSession } from './drive/session';
import { InstanceContext } from './instance';
import { AccountSetupPage } from './pages/AccountSetup';
import { AdminPage } from './pages/Admin';
import { LoginPage } from './pages/Login';
import { PublicLinkPage } from './pages/PublicLink';
import { PublicRequestPage } from './pages/PublicRequest';
import { RecoverPage } from './pages/Recover';
import { AboutPage } from './pages/About';
import { WelcomePage } from './pages/Welcome';
import { MaintenanceScreen } from './components/Maintenance';
import { SecurityNotice } from './components/SecurityNotice';
import { BrowserCheck } from './support/BrowserCheck';
import { type BrowserSupport, checkBrowser as defaultCheckBrowser } from './support/browser';
import { SettingsPage } from './pages/Settings';
import { NativeSessionReporter } from './native/NativeSession';

function Protected({ children, admin = false }: { children: ReactNode; admin?: boolean }) {
  const { status, me } = useAuth();
  if (status !== 'unlocked' || !me) return <Navigate to="/login" replace />;
  if (admin && me.role !== 'admin') return <Navigate to="/" replace />;
  return <>{children}</>;
}

/** Tras registrarse por invitación, la primera parada son los primeros pasos (change 15). */
export const AFTER_REGISTER_KEY = 'fd-after-register';

/** Destino al quedar la sesión abierta; la marca la borra la página de primeros pasos. */
function afterAuthTarget(): string {
  try {
    return sessionStorage.getItem(AFTER_REGISTER_KEY) === '/welcome' ? '/welcome' : '/';
  } catch {
    return '/';
  }
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  if (status === 'unlocked') return <Navigate to={afterAuthTarget()} replace />;
  return <>{children}</>;
}

function AdminTotpBanner() {
  const { t } = useTranslation();
  const { me } = useAuth();
  if (!me || me.role !== 'admin' || me.totpEnabled) return null;
  return (
    <p className="fd-alert fd-banner" role="alert">
      {t('settings.totp.adminMissing')} <NavLink to="/settings">{t('nav.settings')}</NavLink>
    </p>
  );
}

/** Páginas públicas sin sesión (change 11): enlaces y solicitudes de archivos. */
const PUBLIC_PAGE = /^\/(s|r)\/[^/]+\/?$/;

/**
 * Marco de las páginas públicas: marca de la instancia y créditos (AGPL), sin cuenta, sin
 * búsqueda y sin restaurar ninguna sesión (no se toca el dispositivo del visitante).
 */
function PublicShell({ instance }: { instance: InstanceInfo }) {
  return (
    <div className="fd-app fd-app--public">
      <PublicHeader brand={instance.brand} />
      <main className="fd-main">
        <Routes>
          <Route path="/s/:id" element={<PublicLinkPage />} />
          <Route path="/r/:id" element={<PublicRequestPage />} />
        </Routes>
      </main>
      <Credits />
    </div>
  );
}

const NON_DRIVE = /^\/(login|invite|setup|recover|settings|admin|welcome|about)(\/|$)/;

function Shell({
  instance,
  brandError,
  checkBrowser,
}: {
  instance: InstanceInfo;
  brandError: boolean;
  checkBrowser: () => Promise<BrowserSupport>;
}) {
  const { t } = useTranslation();
  const { status } = useAuth();
  const { pathname } = useLocation();
  useEffect(() => {
    if (status !== 'unlocked') endDriveSession();
  }, [status]);
  return (
    <div className="fd-app">
      <NativeSessionReporter serverName={instance.brand.name} />
      <Header brand={instance.brand} search={!NON_DRIVE.test(pathname)} />
      <main className="fd-main">
        {brandError && (
          <p className="fd-notice" role="status">
            {t('app.offlineBrand')}
          </p>
        )}
        <BrowserCheck check={checkBrowser} allowBlocked={pathname === '/about'}>
          <AppRoutes />
        </BrowserCheck>
      </main>
      <Credits />
    </div>
  );
}

function AppRoutes() {
  const { t } = useTranslation();
  const { status, maintenance, me, logout } = useAuth();
  const { pathname } = useLocation();
  // Modo «solo admin» (change 15): quien no es admin ve el aviso en lugar de la app.
  if (maintenance && me?.role !== 'admin' && pathname !== '/about' && pathname !== '/login') {
    return (
      <MaintenanceScreen
        message={maintenance.message}
        onLogout={status === 'unlocked' || status === 'error' ? () => void logout() : undefined}
      />
    );
  }
  if (status === 'loading') return <Spinner label={t('app.loading')} />;
  if (status === 'error' && pathname !== '/about') {
    return (
      <p className="fd-alert" role="alert">
        {t('errors.network')}
      </p>
    );
  }
  return (
    <>
      <AdminTotpBanner />
      <SecurityNotice />
      <Routes>
        <Route path="/about" element={<AboutPage />} />
        <Route
          path="/welcome"
          element={
            <Protected>
              <WelcomePage />
            </Protected>
          }
        />
        <Route
          path="/login"
          element={
            <PublicOnly>
              <LoginPage />
            </PublicOnly>
          }
        />
        <Route
          path="/invite"
          element={
            <PublicOnly>
              <AccountSetupPage mode="invite" />
            </PublicOnly>
          }
        />
        <Route
          path="/setup"
          element={
            <PublicOnly>
              <AccountSetupPage mode="setup" />
            </PublicOnly>
          }
        />
        <Route
          path="/recover"
          element={
            <PublicOnly>
              <RecoverPage />
            </PublicOnly>
          }
        />
        <Route
          path="/settings"
          element={
            <Protected>
              <SettingsPage />
            </Protected>
          }
        />
        <Route
          path="/admin"
          element={
            <Protected admin>
              <AdminPage />
            </Protected>
          }
        />
        {/* Mi unidad, carpetas y vistas: un único explorador montado (conserva su estado). */}
        <Route
          path="/*"
          element={
            <Protected>
              <Drive />
            </Protected>
          }
        />
      </Routes>
    </>
  );
}

export function App({
  loadInstance = fetchInstance,
  restore,
  checkBrowser = defaultCheckBrowser,
}: {
  loadInstance?: typeof fetchInstance;
  restore?: typeof flows.restore;
  checkBrowser?: () => Promise<BrowserSupport>;
}) {
  const [instance, setInstance] = useState<InstanceInfo>(FALLBACK_INSTANCE);
  const [brandError, setBrandError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    loadInstance(controller.signal)
      .then((info) => setInstance(info))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          console.warn('Could not load /api/instance', error);
          setBrandError(true);
        }
      });
    return () => controller.abort();
  }, [loadInstance]);

  useEffect(() => applyBrand(instance.brand), [instance.brand]);
  const { pathname } = useLocation();

  if (PUBLIC_PAGE.test(pathname)) {
    return (
      <InstanceContext.Provider value={instance}>
        <PublicShell instance={instance} />
      </InstanceContext.Provider>
    );
  }

  return (
    <InstanceContext.Provider value={instance}>
      <AuthProvider restore={restore}>
        <SearchProvider>
          <Shell instance={instance} brandError={brandError} checkBrowser={checkBrowser} />
        </SearchProvider>
      </AuthProvider>
    </InstanceContext.Provider>
  );
}
