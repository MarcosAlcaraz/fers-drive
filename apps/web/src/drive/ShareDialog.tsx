/**
 * Diálogo «Compartir» (change 10; enlaces y solicitudes, change 11): añadir a alguien por su nombre de usuario exacto, con su huella
 * para compararla fuera de banda; lista de personas con acceso (rol, huella, quitar). Quitar a
 * alguien rota las claves del subárbol en este navegador (docs/criptografia.md §2.7).
 */
import type {
  NodeSharesResponse,
  OutgoingShare,
  PublicIdentity,
  ShareRole,
} from '@fers-drive/shared';
import { Fingerprint, ShieldAlert, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../components/Form';
import type { TrustInfo } from './keyring';
import { LinkSection, RequestSection } from './LinkSections';
import type { DriveStore, DroppedGrant } from './store';
import { Modal } from './ui';

interface Candidate {
  identity: PublicIdentity;
  trust: TrustInfo;
}

function TrustBadge({ trust }: { trust: TrustInfo | null }) {
  const { t } = useTranslation();
  if (!trust) return null;
  const Icon = trust.status === 'changed' ? ShieldAlert : ShieldCheck;
  return (
    <span className="fd-badge fd-share__trust" data-trust={trust.status} data-testid="trust-badge">
      <Icon size={14} aria-hidden="true" />
      {t(`share.trust.${trust.status}`)}
    </span>
  );
}

export function ShareDialog({
  store,
  nodeId,
  name,
  onClose,
  onDone,
}: {
  store: DriveStore;
  nodeId: string;
  name: string;
  onClose: () => void;
  /** Mensaje para el aviso al terminar una acción. */
  onDone: (message: string) => void;
}) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [data, setData] = useState<NodeSharesResponse | null>(null);
  const [trusts, setTrusts] = useState<Map<string, TrustInfo>>(new Map());
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<ShareRole>('reader');
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [verified, setVerified] = useState(false);
  const [acceptChange, setAcceptChange] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showFp, setShowFp] = useState<string | null>(null);
  /** Rotación detenida por elementos indescifrables (M3): el dueño decide si apartarlos. */
  const [blocked, setBlocked] = useState<{ count: number } | null>(null);
  /** Restos de importaciones cerradas que impiden rotar (L4): cuántos hay bajo este nodo. */
  const [leftover, setLeftover] = useState<number | null>(null);
  /** Grants que la última rotación no mantuvo, con el motivo (Baja 3). */
  const [dropped, setDropped] = useState<DroppedGrant[]>([]);
  /** Intención de rotar anotada en el llavero (aunque el servidor diga que no hace falta). */
  const [localPending, setLocalPending] = useState(false);

  const reload = useCallback(async () => {
    const next = await store.shares(nodeId);
    const map = new Map<string, TrustInfo>();
    for (const s of [...next.direct, ...next.inherited]) {
      if (map.has(s.grantee.id)) continue;
      map.set(
        s.grantee.id,
        await store.keyring
          .check(s.grantee)
          .catch(() => ({ status: 'changed' as const, fingerprint: '' })),
      );
    }
    setTrusts(map);
    setData(next);
    const intents = await store.keyring.intents().catch(() => ({}));
    setLocalPending(nodeId in intents);
  }, [store, nodeId]);

  useEffect(() => {
    // En un callback (no en el cuerpo del efecto): la carga es asíncrona.
    void Promise.resolve()
      .then(reload)
      .catch((e: unknown) => setError(errorMessage(e)));
    // Solo al abrir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      const err = e as { code?: string; undecryptable?: { count: number } };
      if (err.code === 'rotation_blocked' && err.undecryptable) setBlocked(err.undecryptable);
      else setError(errorMessage(e));
      if (err.code === 'import_pending') {
        const left = await store.leftoverImported({ underId: nodeId }).catch(() => []);
        setLeftover(left.length > 0 ? left.length : null);
      }
      await reload().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const search = (e: FormEvent) => {
    e.preventDefault();
    const q = username.trim().toLowerCase();
    if (!q || busy) return;
    void act('lookup', async () => {
      setCandidate(null);
      setVerified(false);
      setAcceptChange(false);
      try {
        setCandidate(await store.lookup(q));
      } catch (err) {
        if ((err as { code?: string }).code === 'not_found') {
          throw Object.assign(new Error('user_not_found'), { code: 'user_not_found' });
        }
        throw err;
      }
    });
  };

  const add = () => {
    if (!candidate) return;
    const already = data?.direct.some((s) => s.grantee.id === candidate.identity.id);
    void act('add', async () => {
      if (already) throw Object.assign(new Error('already_shared'), { code: 'already_shared' });
      await store.share(nodeId, candidate.identity, role, {
        accept: acceptChange,
        verified,
      });
      onDone(t('share.toast.added', { name: candidate.identity.username }));
      setCandidate(null);
      setUsername('');
    });
  };

  const changeRole = (share: OutgoingShare, next: ShareRole) =>
    void act(`role:${share.id}`, async () => {
      await store.changeRole(share, next);
      onDone(t('share.toast.roleChanged', { name: share.grantee.username }));
    });

  const remove = (share: OutgoingShare) =>
    void act(`remove:${share.id}`, async () => {
      setDropped([]);
      const r = await store.removeShare(share);
      onDone(t('share.toast.removedRotated', { name: share.grantee.username }));
      // Grants que no llevaban mi firma (o con claves cambiadas): no se re-sellaron (A1).
      setDropped(r.dropped);
    });

  const retryRotation = (quarantine = false) =>
    void act('rotate', async () => {
      setDropped([]);
      const r = await store.rotate(nodeId, { quarantine });
      setBlocked(null);
      onDone(
        r.quarantined > 0
          ? t('share.toast.rotatedQuarantined', { count: r.quarantined })
          : t('share.toast.rotated'),
      );
      setDropped(r.dropped);
    });

  const markVerified = (identity: PublicIdentity, value: boolean) =>
    void act(`verify:${identity.id}`, async () => {
      await store.keyring.setVerified(identity.id, value);
    });

  const blockedByChange = candidate?.trust.status === 'changed' && !acceptChange;

  return (
    <Modal
      title={t('share.title', { name })}
      onClose={onClose}
      testId="share-dialog"
      size="lg"
      initialFocus="#fd-share-user"
      actions={
        <button type="button" className="fd-button" onClick={onClose}>
          {t('share.done')}
        </button>
      }
    >
      <form className="fd-share__add" onSubmit={search}>
        <label htmlFor="fd-share-user" className="fd-visually-hidden">
          {t('share.username')}
        </label>
        <input
          id="fd-share-user"
          className="fd-input"
          placeholder={t('share.usernamePlaceholder')}
          autoComplete="off"
          spellCheck={false}
          value={username}
          maxLength={32}
          onChange={(e) => {
            setUsername(e.target.value);
            setCandidate(null);
          }}
        />
        <button type="submit" className="fd-button fd-button--tonal" disabled={!username.trim()}>
          {t('share.find')}
        </button>
      </form>
      <p className="fd-hint">{t('share.exactHint')}</p>

      {candidate && (
        <div className="fd-share__candidate" data-testid="share-candidate">
          <div className="fd-share__person">
            <strong>{candidate.identity.username}</strong>
            <TrustBadge trust={candidate.trust} />
          </div>
          <p className="fd-share__fp" data-testid="candidate-fingerprint">
            <Fingerprint size={16} aria-hidden="true" />
            <code>{candidate.trust.fingerprint}</code>
          </p>
          {candidate.trust.status === 'changed' ? (
            <div className="fd-alert" role="alert">
              <p>
                {t('share.changedWarning', {
                  name: candidate.identity.username,
                  previous: candidate.trust.previous ?? '—',
                })}
              </p>
              <label className="fd-checkbox">
                <input
                  type="checkbox"
                  checked={acceptChange}
                  onChange={(e) => setAcceptChange(e.target.checked)}
                />
                {t('share.acceptChange')}
              </label>
            </div>
          ) : (
            candidate.trust.status !== 'verified' && (
              <label className="fd-checkbox">
                <input
                  type="checkbox"
                  checked={verified}
                  onChange={(e) => setVerified(e.target.checked)}
                  data-testid="verify-checkbox"
                />
                {t('share.compared')}
              </label>
            )
          )}
          <div className="fd-share__row">
            <label className="fd-visually-hidden" htmlFor="fd-share-role">
              {t('share.role')}
            </label>
            <select
              id="fd-share-role"
              className="fd-select"
              value={role}
              onChange={(e) => setRole(e.target.value as ShareRole)}
              data-testid="share-role"
            >
              <option value="reader">{t('share.roles.reader')}</option>
              <option value="editor">{t('share.roles.editor')}</option>
            </select>
            <button
              type="button"
              className="fd-button"
              onClick={add}
              disabled={busy !== null || blockedByChange}
              data-testid="share-submit"
            >
              <UserPlus size={18} aria-hidden="true" />
              {t('share.share')}
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="fd-alert" role="alert" data-testid="share-error">
          {error}
        </p>
      )}
      {busy === 'rotate' || busy?.startsWith('remove:') ? (
        <p className="fd-hint" role="status" data-testid="rotating">
          {t('share.rotating')}
        </p>
      ) : null}

      {dropped.length > 0 && (
        <div className="fd-alert" role="alert" data-testid="dropped-grants">
          <p>{t('share.droppedGrants', { count: dropped.length })}</p>
          <ul>
            {dropped.map((d) => (
              <li key={d.shareId} data-testid="dropped-grant" data-reason={d.reason}>
                {t('share.droppedGrant', {
                  name: d.username,
                  reason: t(`share.dropReason.${d.reason}`),
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {blocked && busy === null && (
        <div className="fd-alert" role="alert" data-testid="rotation-blocked">
          <p>{t('share.rotationBlocked', { count: blocked.count })}</p>
          <button
            type="button"
            className="fd-button fd-button--danger"
            onClick={() => retryRotation(true)}
            data-testid="rotation-quarantine"
          >
            {t('share.quarantineAndRotate', { count: blocked.count })}
          </button>
        </div>
      )}
      {leftover !== null && busy === null && (
        <div className="fd-alert" role="alert" data-testid="rotation-import-leftover">
          <p>{t('share.importLeftover', { count: leftover })}</p>
          <button
            type="button"
            className="fd-button fd-button--danger"
            data-testid="rotation-purge-leftover"
            onClick={() => {
              if (!window.confirm(t('share.importLeftoverConfirm', { count: leftover }))) return;
              void act('purge-leftover', async () => {
                await store.purgeLeftoverImports({ underId: nodeId });
                setLeftover(null);
                await store.rotate(nodeId);
                onDone(t('share.toast.rotated'));
              });
            }}
          >
            {t('share.importLeftoverPurge', { count: leftover })}
          </button>
        </div>
      )}
      {(data?.rotationPending || localPending) && busy === null && !blocked && (
        <div className="fd-alert" role="alert" data-testid="rotation-pending">
          <p>{t('share.rotationPending')}</p>
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => retryRotation()}
          >
            {t('share.retryRotation')}
          </button>
        </div>
      )}

      <h3 className="fd-share__heading">{t('share.peopleWithAccess')}</h3>
      <ul className="fd-share__list" data-testid="share-list">
        <li className="fd-share__item">
          <span className="fd-share__person">
            <strong>{t('share.you')}</strong>
          </span>
          <span className="fd-hint">{t('share.owner')}</span>
        </li>
        {data?.direct.map((s) => {
          const trust = trusts.get(s.grantee.id) ?? null;
          return (
            <li key={s.id} className="fd-share__item" data-testid={`share-${s.grantee.username}`}>
              <span className="fd-share__person">
                <strong>{s.grantee.username}</strong>
                <TrustBadge trust={trust} />
                <button
                  type="button"
                  className="fd-link-button"
                  onClick={() => setShowFp(showFp === s.id ? null : s.id)}
                  aria-expanded={showFp === s.id}
                >
                  {t('share.fingerprint')}
                </button>
              </span>
              <span className="fd-share__controls">
                <select
                  className="fd-select"
                  aria-label={t('share.roleFor', { name: s.grantee.username })}
                  value={s.role}
                  disabled={busy !== null}
                  onChange={(e) => changeRole(s, e.target.value as ShareRole)}
                >
                  <option value="reader">{t('share.roles.reader')}</option>
                  <option value="editor">{t('share.roles.editor')}</option>
                </select>
                <button
                  type="button"
                  className="fd-icon-button"
                  aria-label={t('share.remove', { name: s.grantee.username })}
                  title={t('share.remove', { name: s.grantee.username })}
                  disabled={busy !== null}
                  onClick={() => remove(s)}
                >
                  <Trash2 size={18} aria-hidden="true" />
                </button>
              </span>
              {showFp === s.id && trust && (
                <div className="fd-share__fpbox">
                  <code>{trust.fingerprint}</code>
                  {trust.status !== 'changed' && (
                    <label className="fd-checkbox">
                      <input
                        type="checkbox"
                        checked={trust.status === 'verified'}
                        onChange={(e) => markVerified(s.grantee, e.target.checked)}
                      />
                      {t('share.compared')}
                    </label>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {data?.inherited.map((s) => (
          <li key={s.id} className="fd-share__item fd-share__item--inherited">
            <span className="fd-share__person">
              <strong>{s.grantee.username}</strong>
            </span>
            <span className="fd-hint">
              {t('share.inherited', { role: t(`share.roles.${s.role}`) })}
            </span>
          </li>
        ))}
      </ul>
      <p className="fd-hint fd-share__limits">{t('share.limits')}</p>
      <LinkSection
        store={store}
        nodeId={nodeId}
        onDone={onDone}
        onDropped={setDropped}
        onRotationBlocked={setBlocked}
      />
      {store.nodes.get(nodeId)?.type === 'folder' && (
        <RequestSection store={store} folderId={nodeId} onDone={onDone} />
      )}
    </Modal>
  );
}
