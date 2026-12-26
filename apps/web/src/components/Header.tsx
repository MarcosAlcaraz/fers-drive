import type { Brand } from '@fers-drive/shared';
import { HardDrive, LogOut, Settings, Shield, LifeBuoy, Users } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { BrandLogo } from '../drive/icons';
import { SearchBox } from '../drive/SearchBox';
import { openAccounts } from '../native/bridge';
import { UpdateButton } from '../native/UpdateButton';
import { useNative } from '../native/useNative';
import { LanguageSelect } from './LanguageSelect';
import { ThemeSelect } from './ThemeSelect';

/**
 * Barra superior: marca de la instancia, buscador (en las vistas del explorador) y menú de la
 * cuenta (ajustes, idioma, tema, administración y cerrar sesión). Sin sesión: idioma y tema.
 */
export function Header({ brand, search = false }: { brand: Brand; search?: boolean }) {
  const { t } = useTranslation();
  const { me } = useAuth();
  return (
    <header className="fd-header">
      <Link className="fd-brand" to="/" aria-label={t('header.home', { name: brand.name })}>
        {brand.logoUrl ? (
          <img className="fd-brand__logo" src={brand.logoUrl} alt="" width={36} height={36} />
        ) : (
          <BrandLogo size={36} />
        )}
        <span className="fd-brand__name" data-testid="brand-name">
          {brand.name}
        </span>
      </Link>
      {me && search && <SearchBox userId={me.id} />}
      <UpdateButton />
      {me ? (
        <AccountMenu />
      ) : (
        <div className="fd-header__actions" role="group" aria-label={t('header.settings')}>
          <LanguageSelect />
          <ThemeSelect />
        </div>
      )}
    </header>
  );
}

/**
 * Barra de las páginas públicas (enlaces y solicitudes, change 11): marca, idioma y tema. Sin
 * cuenta ni enlace a la app (el visitante no tiene sesión).
 */
export function PublicHeader({ brand }: { brand: Brand }) {
  const { t } = useTranslation();
  return (
    <header className="fd-header">
      <span className="fd-brand">
        {brand.logoUrl ? (
          <img className="fd-brand__logo" src={brand.logoUrl} alt="" width={36} height={36} />
        ) : (
          <BrandLogo size={36} />
        )}
        <span className="fd-brand__name" data-testid="brand-name">
          {brand.name}
        </span>
      </span>
      <div className="fd-header__actions" role="group" aria-label={t('header.settings')}>
        <LanguageSelect />
        <ThemeSelect />
      </div>
    </header>
  );
}

function AccountMenu() {
  const { t } = useTranslation();
  const { me, logout } = useAuth();
  const native = useNative();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    ref.current
      ?.querySelector<HTMLElement>('.fd-account__panel a, .fd-account__panel select')
      ?.focus();
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  if (!me) return null;
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div
      className="fd-account"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="fd-avatar"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={id}
        aria-label={t('account.open', { name: me.username })}
        title={me.username}
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">{me.username.slice(0, 1).toUpperCase()}</span>
        <span className="fd-visually-hidden" data-testid="current-user">
          {me.username}
        </span>
      </button>
      <div id={id} className="fd-account__panel" hidden={!open} data-testid="account-menu">
        <div className="fd-account__who">
          <span className="fd-avatar fd-avatar--lg" aria-hidden="true">
            {me.username.slice(0, 1).toUpperCase()}
          </span>
          <strong>{me.username}</strong>
          <span className="fd-hint">
            {me.role === 'admin' ? t('account.roleAdmin') : t('account.roleUser')}
          </span>
        </div>
        <nav className="fd-account__links" aria-label={t('nav.label')}>
          {/* Dentro de la app Android: su selector de cuentas (otros servidores o usuarios). */}
          {native && (
            <button
              type="button"
              className="fd-account__link fd-account__link--button"
              onClick={() => {
                setOpen(false);
                void openAccounts().catch(() => undefined);
              }}
              data-testid="native-accounts"
            >
              <Users size={18} aria-hidden="true" />
              {t('nav.accounts')}
            </button>
          )}
          <Link to="/" className="fd-account__link" onClick={() => setOpen(false)}>
            <HardDrive size={18} aria-hidden="true" />
            {t('nav.home')}
          </Link>
          <Link to="/settings" className="fd-account__link" onClick={() => setOpen(false)}>
            <Settings size={18} aria-hidden="true" />
            {t('nav.settings')}
          </Link>
          <Link to="/welcome" className="fd-account__link" onClick={() => setOpen(false)}>
            <LifeBuoy size={18} aria-hidden="true" />
            {t('nav.welcome')}
          </Link>
          {me.role === 'admin' && (
            <Link to="/admin" className="fd-account__link" onClick={() => setOpen(false)}>
              <Shield size={18} aria-hidden="true" />
              {t('nav.admin')}
            </Link>
          )}
        </nav>
        <div className="fd-account__prefs">
          <LanguageSelect showLabel />
          <ThemeSelect showLabel />
        </div>
        <button
          type="button"
          className="fd-button fd-button--tonal fd-account__logout"
          onClick={() => {
            setOpen(false);
            void logout().then(() => navigate('/login', { replace: true }));
          }}
        >
          <LogOut size={18} aria-hidden="true" />
          {t('nav.logout')}
        </button>
      </div>
    </div>
  );
}
