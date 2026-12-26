import type {
  AdminStorage,
  PoolPlanResponse,
  StorageCandidate,
  StorageJob,
  StoragePoolMode,
  StorageWizard,
} from '@fers-drive/shared';
import { DISK_NAME_RE, POOL_MAX_COPIES, POOL_MIN_COPIES } from '@fers-drive/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, get, post } from '../api';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';

const GB = 1e9;
const gb = (bytes: number | null | undefined, lng: string) =>
  bytes === null || bytes === undefined
    ? '—'
    : `${(bytes / GB).toLocaleString(lng, { maximumFractionDigits: 2 })} GB`;
const when = (iso: string | null, lng: string) =>
  iso ? new Date(iso).toLocaleString(lng, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

type Target = AdminStorage['targets'][number];

/** Estado legible de un destino: disponible, motivo si no, y su papel en el pool. */
function TargetState({ target }: { target: Target }) {
  const { t } = useTranslation();
  if (!target.available) {
    const problem = target.problem ?? 'root_unavailable';
    return (
      <span className="fd-badge" data-status="unavailable" data-testid="target-state">
        {t('admin.pool.problems.' + problem, { defaultValue: t('admin.storage.unavailable') })}
      </span>
    );
  }
  return (
    <span className="fd-badge" data-status={target.status} data-testid="target-state">
      {t(`admin.storage.statuses.${target.status}`)}
    </span>
  );
}

/** Salud por destino: espacio, uso (con réplicas), estado, papel y última verificación. */
export function PoolHealth({ data, onChanged }: { data: AdminStorage; onChanged: () => void }) {
  const { t, i18n } = useTranslation();
  const lng = i18n.language;
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string | null>(null);
  const [wizard, setWizard] = useState(false);
  const job = data.job;
  const active = job && (job.status === 'running' || job.status === 'waiting');

  // Mientras hay un trabajo activo, el panel se refresca solo.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(onChanged, 2000);
    return () => clearInterval(timer);
  }, [active, onChanged]);

  const startJob = (kind: 'verify' | 'rebalance') => {
    setError(null);
    post('/api/admin/storage/jobs', { kind }).then(onChanged, (e) => setError(errorMessage(e)));
  };

  return (
    <div data-testid="storage-pool">
      <StorageChoiceCard data={data} onOpen={() => setWizard(true)} />
      <h3>{t('admin.pool.title')}</h3>
      <p className="fd-hint">{t(`admin.pool.modeHelp.${data.pool.mode}`)}</p>
      <p data-testid="pool-mode" data-mode={data.pool.mode}>
        {t('admin.pool.mode')}: <strong>{t(`admin.pool.modes.${data.pool.mode}`)}</strong>
        {data.pool.mode === 'mirror' && ` · ${t('admin.pool.copiesN', { n: data.pool.copies })}`}
        {' · '}
        {t('admin.pool.usable')}: <strong>{gb(data.pool.usableBytes, lng)}</strong>
      </p>
      {data.pool.degraded && (
        <p className="fd-alert" role="status" data-testid="pool-degraded">
          {t('admin.pool.degraded', { count: data.pool.missingCopies })}
        </p>
      )}
      <ErrorAlert message={error} />
      <table className="fd-table" data-testid="storage-targets">
        <thead>
          <tr>
            <th scope="col">{t('admin.storage.name')}</th>
            <th scope="col">{t('admin.storage.path')}</th>
            <th scope="col">{t('admin.storage.status')}</th>
            <th scope="col">{t('admin.pool.role')}</th>
            <th scope="col">{t('admin.storage.free')}</th>
            <th scope="col">{t('admin.pool.used')}</th>
            <th scope="col">{t('admin.pool.lastVerify')}</th>
          </tr>
        </thead>
        <tbody>
          {data.targets.map((target) => (
            <tr key={target.id} data-testid="storage-target" data-name={target.name}>
              <td>{target.name}</td>
              <td>
                <code>{target.rootPath}</code>
              </td>
              <td>
                <TargetState target={target} />
              </td>
              <td data-testid="target-role">
                {target.status === 'retired'
                  ? target.draining
                    ? t('admin.pool.roles.draining')
                    : t('admin.pool.roles.retired')
                  : target.poolMember
                    ? t('admin.pool.roles.member')
                    : t('admin.pool.roles.isolated')}
                {data.pool.mode === 'fill' && target.poolMember && (
                  <span className="fd-hint">
                    {' '}
                    · {t('admin.pool.priorityN', { n: target.priority })}
                  </span>
                )}
                {target.sharesFilesystemWith.length > 0 && (
                  <span className="fd-hint"> · {t('admin.pool.sameFs')}</span>
                )}
              </td>
              <td>
                {gb(target.freeBytes, lng)} / {gb(target.totalBytes, lng)}
              </td>
              <td data-testid="target-used">
                {gb(target.usedBytes, lng)}
                {target.replicaBytes > 0 && (
                  <span className="fd-hint">
                    {' '}
                    ({t('admin.pool.replicas', { size: gb(target.replicaBytes, lng) })})
                  </span>
                )}
              </td>
              <td data-testid="target-verify">
                {when(target.lastVerifiedAt, lng)}
                {target.lastVerify && (
                  <span className="fd-hint">
                    {' '}
                    {t('admin.pool.verifySummary', target.lastVerify)}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {job && <JobPanel job={job} onChanged={onChanged} />}
      <div className="fd-actions fd-actions--start">
        <button
          type="button"
          className="fd-button"
          onClick={() => setWizard(true)}
          disabled={Boolean(active && !job?.auto)}
          data-testid="pool-wizard-open"
        >
          {t('admin.pool.openWizard')}
        </button>
        <button
          type="button"
          className="fd-button fd-button--tonal"
          onClick={() => startJob('verify')}
          disabled={Boolean(active)}
        >
          {t('admin.pool.verifyNow')}
        </button>
        {data.pool.mode !== 'mirror' && (
          <button
            type="button"
            className="fd-button fd-button--tonal"
            onClick={() => startJob('rebalance')}
            disabled={Boolean(active)}
          >
            {t('admin.pool.rebalance')}
          </button>
        )}
      </div>
      {wizard && (
        <PoolWizard
          data={data}
          onClose={() => setWizard(false)}
          onApplied={() => {
            setWizard(false);
            onChanged();
          }}
          onTargetsChanged={onChanged}
        />
      )}
    </div>
  );
}

/** Clave local del aviso «elige dónde guardar los archivos» descartado. */
export const STORAGE_CHOICE_DISMISSED_KEY = 'fd.storageChoiceDismissed';

/**
 * Aviso para instalaciones nuevas (change 20, D-039): mientras haya un único destino y ningún dato,
 * propone elegir dónde guardar los archivos (el destino por defecto o un disco detectado) con el
 * asistente. Con datos o con más destinos no aparece nunca (una instancia en uso no lo ve).
 */
function StorageChoiceCard({ data, onOpen }: { data: AdminStorage; onOpen: () => void }) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_CHOICE_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const fresh =
    data.targets.length === 1 &&
    data.usedBytes === 0 &&
    data.targets.every((x) => x.usedBytes === 0 && x.pendingBytes === 0);
  if (!fresh || dismissed) return null;
  const dismiss = () => {
    try {
      localStorage.setItem(STORAGE_CHOICE_DISMISSED_KEY, '1');
    } catch {
      // sin almacenamiento local: solo se oculta en esta visita
    }
    setDismissed(true);
  };
  return (
    <div className="fd-card fd-card--inner" role="note" data-testid="storage-choice">
      <p>
        <strong>{t('admin.pool.choice.title')}</strong>
      </p>
      <p className="fd-hint">
        {t('admin.pool.choice.body', { path: data.targets[0]?.rootPath ?? '' })}
      </p>
      <div className="fd-actions fd-actions--start">
        <button type="button" className="fd-button fd-button--tonal" onClick={onOpen}>
          {t('admin.pool.choice.open')}
        </button>
        <button type="button" className="fd-button fd-button--text" onClick={dismiss}>
          {t('admin.pool.choice.keep')}
        </button>
      </div>
    </div>
  );
}

/** Siguiente nombre libre `discoN` para sugerir en el comando de etiquetado. */
function nextDiskName(taken: string[]): string {
  for (let i = 1; ; i++) if (!taken.includes(`disco${i}`)) return `disco${i}`;
}

/**
 * Cómo añadir un disco con la raíz de discos (D-039): el contenedor no puede etiquetar ni montar,
 * así que se muestra el comando exacto que ejecuta el propietario en el host.
 */
function DiskInstructions({
  disksRoot,
  rootState,
  taken,
}: {
  disksRoot: string | null;
  rootState: StorageWizard['disksRootState'] | undefined;
  taken: string[];
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(() => nextDiskName(taken));
  const valid = DISK_NAME_RE.test(name);
  if (!disksRoot) {
    return (
      <div className="fd-hint" data-testid="disks-setup">
        <p>{t('admin.pool.disks.notConfigured')}</p>
        <ol>
          <li>
            {t('admin.pool.disks.stepInstall')} <code>sudo deploy/host/install-disks.sh</code>
          </li>
          <li>
            {t('admin.pool.disks.stepLabel')} <code>sudo fd-disk label /dev/sdX1 disco1</code>{' '}
            {t('admin.pool.disks.stepAllowShort')} <code>sudo fd-disk allow /dev/sdX1</code>)
          </li>
          <li>{t('admin.pool.disks.stepPlug')}</li>
        </ol>
        <p>{t('admin.pool.wizard.mountHelp')}</p>
      </div>
    );
  }
  return (
    <div className="fd-hint" data-testid="disks-howto">
      {rootState && rootState !== 'ok' && (
        <p className="fd-alert" role="status" data-testid="disks-root-state">
          {t(`admin.pool.disks.root.${rootState}`, { path: disksRoot })}
        </p>
      )}
      <p>{t('admin.pool.disks.howto')}</p>
      <div className="fd-form-field">
        <label htmlFor="disk-name">{t('admin.pool.disks.name')}</label>
        <input
          id="disk-name"
          className="fd-input"
          value={name}
          maxLength={9}
          onChange={(e) => setName(e.target.value.toLowerCase())}
          aria-invalid={!valid}
        />
        {!valid && <div className="fd-hint">{t('admin.pool.disks.nameRule')}</div>}
      </div>
      <ol>
        <li>
          {t('admin.pool.disks.stepList')} <code>sudo fd-disk list</code>
        </li>
        <li>
          {t('admin.pool.disks.stepLabelExact')}{' '}
          <code data-testid="disk-label-command">
            sudo fd-disk label /dev/sdX1 {valid ? name : 'disco1'}
          </code>
          <div>
            {t('admin.pool.disks.stepAllow')}{' '}
            <code data-testid="disk-allow-command">sudo fd-disk allow /dev/sdX1</code>
          </div>
        </li>
        <li>
          {t('admin.pool.disks.stepPlugExact', { path: `${disksRoot}/${valid ? name : 'disco1'}` })}
        </li>
      </ol>
      <p>{t('admin.pool.disks.noFormat')}</p>
    </div>
  );
}

function JobPanel({ job, onChanged }: { job: StorageJob; onChanged: () => void }) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string | null>(null);
  const active = job.status === 'running' || job.status === 'waiting';
  const s = job.stats;
  return (
    <div className="fd-card fd-card--inner" data-testid="storage-job" data-status={job.status}>
      <p>
        <strong>{t(`admin.pool.jobs.${job.kind}`)}</strong>
        {job.auto && <span className="fd-hint"> · {t('admin.pool.auto')}</span>} ·{' '}
        <span data-testid="storage-job-status">{t(`admin.pool.jobStatus.${job.status}`)}</span>
      </p>
      <p data-testid="storage-job-progress">
        {t('admin.pool.progress', { scanned: s.scanned, total: s.total })} ·{' '}
        {t('admin.pool.counts', s)} · {gb(s.bytes, i18n.language)}
      </p>
      {job.status === 'waiting' && (
        <p className="fd-alert">
          {job.errorCode === 'drain_pending'
            ? t('admin.pool.drainPendingHelp', { count: s.remaining ?? 0 })
            : t('admin.pool.waitingHelp')}
        </p>
      )}
      {(s.skipped ?? 0) > 0 && (
        <p className="fd-hint" data-testid="storage-job-skipped">
          {t('admin.pool.skipped', { count: s.skipped })}
        </p>
      )}
      {(s.unremovable ?? 0) > 0 && (
        <p className="fd-hint" data-testid="storage-job-unremovable">
          {t('admin.pool.unremovable', { count: s.unremovable })}
        </p>
      )}
      {(s.adopted ?? 0) > 0 && (
        <p className="fd-hint" data-testid="storage-job-adopted">
          {t('admin.pool.adopted', { count: s.adopted })}
        </p>
      )}
      {job.errorCode && job.status !== 'waiting' && (
        <p className="fd-hint">{t('admin.pool.errorCode', { code: job.errorCode })}</p>
      )}
      <ErrorAlert message={error} />
      {active && (
        <button
          type="button"
          className="fd-button fd-button--text"
          onClick={() => {
            setError(null);
            post(`/api/admin/storage/jobs/${job.id}/cancel`).then(onChanged, (e) =>
              setError(errorMessage(e)),
            );
          }}
        >
          {t('admin.pool.cancelJob')}
        </button>
      )}
    </div>
  );
}

type Step = 'disks' | 'mode' | 'review' | 'confirm';

/**
 * Asistente de configuración del pool: discos (diagnóstico de solo lectura de las rutas
 * montadas), modo con explicación, revisión del plan del servidor (que valida que sea posible) y
 * confirmación con contraseña y TOTP. Valores seguros por defecto: el modo actual (repartir si no
 * hay otro), los miembros actuales y nada que vaciar.
 */
export function PoolWizard({
  data,
  onClose,
  onApplied,
  onTargetsChanged,
}: {
  data: AdminStorage;
  onClose: () => void;
  onApplied: () => void;
  onTargetsChanged: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lng = i18n.language;
  const errorMessage = useErrorMessage();
  const ref = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<Step>('disks');
  const [candidates, setCandidates] = useState<StorageCandidate[] | null>(null);
  const [disksRoot, setDisksRoot] = useState<string | null>(null);
  const [disksRootState, setDisksRootState] = useState<StorageWizard['disksRootState']>(null);
  const [targets, setTargets] = useState<Target[]>(data.targets);
  const [members, setMembers] = useState<string[]>(
    data.targets
      .filter((x) => x.poolMember && x.status !== 'retired')
      .sort((a, b) => b.priority - a.priority)
      .map((x) => x.id),
  );
  const [drain, setDrain] = useState<string[]>([]);
  const [mode, setMode] = useState<StoragePoolMode>(data.pool.mode);
  const [copies, setCopies] = useState(data.pool.copies);
  const [plan, setPlan] = useState<PoolPlanResponse | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal?.();
    return () => dialog?.close?.();
  }, []);

  const loadCandidates = useCallback(() => {
    get<StorageWizard>('/api/admin/storage/wizard').then(
      (res) => {
        setCandidates(res.candidates);
        setDisksRoot(res.disksRoot ?? null);
        setDisksRootState(res.disksRootState ?? null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [errorMessage]);
  useEffect(loadCandidates, [loadCandidates]);

  const reloadTargets = async () => {
    const res = await get<AdminStorage>('/api/admin/storage');
    setTargets(res.targets);
    onTargetsChanged();
    return res.targets;
  };

  const addCandidate = async (c: StorageCandidate) => {
    setError(null);
    setBusy(true);
    try {
      // Se da de alta aislado: solo entra en el pool al aplicar el asistente.
      const res = await post<{ id: string }>('/api/admin/storage/targets', {
        name: c.name,
        rootPath: c.path,
        poolMember: false,
      });
      await reloadTargets();
      setMembers((m) => [...m, res.id]);
      loadCandidates();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleMember = (id: string, on: boolean) => {
    setMembers((m) => (on ? [...m, id] : m.filter((x) => x !== id)));
    if (on) setDrain((d) => d.filter((x) => x !== id));
  };
  const toggleDrain = (id: string, on: boolean) => {
    setDrain((d) => (on ? [...d, id] : d.filter((x) => x !== id)));
  };
  const move = (id: string, delta: number) => {
    setMembers((m) => {
      const i = m.indexOf(id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= m.length) return m;
      const out = [...m];
      [out[i], out[j]] = [out[j]!, out[i]!];
      return out;
    });
  };

  const review = async () => {
    setError(null);
    setBusy(true);
    try {
      setPlan(
        await post<PoolPlanResponse>('/api/admin/storage/pool/plan', {
          mode,
          copies,
          members,
          drain,
        }),
      );
      setStep('review');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setError(null);
    setBusy(true);
    try {
      const authKey = await flows.reauthKey(password);
      await api('PUT', '/api/admin/storage/pool', {
        mode,
        copies,
        members,
        drain,
        authKey,
        totpCode: code,
      });
      onApplied();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const nameOf = (id: string) => targets.find((x) => x.id === id)?.name ?? id;
  const steps: Step[] = ['disks', 'mode', 'review', 'confirm'];

  return (
    <dialog
      ref={ref}
      className="fd-dialog fd-dialog--wide"
      aria-labelledby="pool-wizard-title"
      data-testid="pool-wizard"
      onCancel={onClose}
    >
      <div className="fd-form">
        <h2 id="pool-wizard-title">{t('admin.pool.wizard.title')}</h2>
        <ol className="fd-steps" aria-label={t('admin.pool.wizard.steps')}>
          {steps.map((s) => (
            <li key={s} aria-current={s === step ? 'step' : undefined}>
              {t(`admin.pool.wizard.step.${s}`)}
            </li>
          ))}
        </ol>

        {step === 'disks' && (
          <section data-testid="pool-step-disks">
            <p className="fd-hint">{t('admin.pool.wizard.disksHelp')}</p>
            <h3>{t('admin.pool.wizard.current')}</h3>
            <ul className="fd-list">
              {targets.map((x) => (
                <li key={x.id} data-testid="wizard-target" data-name={x.name}>
                  <label>
                    <input
                      type="checkbox"
                      checked={members.includes(x.id)}
                      disabled={!x.available}
                      onChange={(e) => toggleMember(x.id, e.target.checked)}
                    />{' '}
                    {t('admin.pool.wizard.inPool', { name: x.name })}
                  </label>{' '}
                  <span className="fd-hint">
                    {gb(x.freeBytes, lng)} {t('admin.pool.wizard.free')} · {gb(x.usedBytes, lng)}{' '}
                    {t('admin.pool.wizard.usedHere')}
                    {!x.available && ` · ${t('admin.storage.unavailable')}`}
                  </span>
                  {!members.includes(x.id) && x.usedBytes > 0 && (
                    <label className="fd-sub">
                      <input
                        type="checkbox"
                        checked={drain.includes(x.id)}
                        onChange={(e) => toggleDrain(x.id, e.target.checked)}
                      />{' '}
                      {t('admin.pool.wizard.drain', { name: x.name })}
                    </label>
                  )}
                </li>
              ))}
            </ul>
            <h3>{t('admin.pool.wizard.mounts')}</h3>
            {candidates === null ? (
              <Spinner label={t('settings.working')} />
            ) : candidates.length === 0 ? (
              <p className="fd-hint">
                {t(disksRoot ? 'admin.pool.wizard.noDisks' : 'admin.pool.wizard.noMounts')}
              </p>
            ) : (
              <ul className="fd-list">
                {candidates.map((c) => (
                  <li
                    key={c.path}
                    data-testid="wizard-candidate"
                    data-state={c.state}
                    data-source={c.source ?? 'mount'}
                  >
                    <strong>{c.name}</strong> <code>{c.path}</code> ·{' '}
                    <span>{t(`admin.pool.candidate.${c.state}`)}</span>
                    {c.source === 'disk' && c.mounted === false && c.state === 'is_target' && (
                      <span className="fd-hint"> · {t('admin.pool.candidate.not_mounted')}</span>
                    )}
                    {c.state === 'not_mounted' && (
                      <span className="fd-hint"> · {t('admin.pool.wizard.notMountedHint')}</span>
                    )}
                    {c.freeBytes !== null && (
                      <span className="fd-hint">
                        {' '}
                        · {gb(c.freeBytes, lng)} / {gb(c.totalBytes, lng)}
                      </span>
                    )}
                    {c.sharesFilesystemWith.length > 0 && c.state === 'ready' && (
                      <span className="fd-hint"> · {t('admin.pool.wizard.sameFsHint')}</span>
                    )}
                    {c.state === 'ready' && (
                      <button
                        type="button"
                        className="fd-button fd-button--tonal"
                        disabled={busy}
                        onClick={() => void addCandidate(c)}
                      >
                        {t('admin.pool.wizard.add')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {candidates !== null && (
              <DiskInstructions
                disksRoot={disksRoot}
                rootState={disksRootState}
                taken={[...candidates.map((c) => c.name), ...targets.map((x) => x.name)]}
              />
            )}
          </section>
        )}

        {step === 'mode' && (
          <section data-testid="pool-step-mode">
            <fieldset className="fd-fieldset">
              <legend>{t('admin.pool.mode')}</legend>
              {(['spread', 'mirror', 'fill'] as const).map((m) => (
                <label key={m} className="fd-radio-card">
                  <input
                    type="radio"
                    name="pool-mode"
                    value={m}
                    checked={mode === m}
                    onChange={() => setMode(m)}
                  />{' '}
                  <strong>{t(`admin.pool.modes.${m}`)}</strong>
                  {m === 'spread' && ` (${t('admin.pool.wizard.recommended')})`}
                  <span className="fd-hint"> {t(`admin.pool.modeHelp.${m}`)}</span>
                </label>
              ))}
            </fieldset>
            {mode === 'mirror' && (
              <div className="fd-form-field">
                <label htmlFor="pool-copies">{t('admin.pool.wizard.copies')}</label>
                <select
                  id="pool-copies"
                  className="fd-input"
                  value={copies}
                  onChange={(e) => setCopies(Number(e.target.value))}
                >
                  {Array.from(
                    { length: POOL_MAX_COPIES - POOL_MIN_COPIES + 1 },
                    (_, i) => POOL_MIN_COPIES + i,
                  ).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
                <div className="fd-hint">{t('admin.pool.wizard.copiesHelp')}</div>
              </div>
            )}
            {mode === 'fill' && (
              <>
                <p className="fd-hint">{t('admin.pool.wizard.orderHelp')}</p>
                <ol className="fd-list">
                  {members.map((id, i) => (
                    <li key={id}>
                      {nameOf(id)}{' '}
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        disabled={i === 0}
                        aria-label={t('admin.pool.wizard.up', { name: nameOf(id) })}
                        onClick={() => move(id, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        disabled={i === members.length - 1}
                        aria-label={t('admin.pool.wizard.down', { name: nameOf(id) })}
                        onClick={() => move(id, 1)}
                      >
                        ↓
                      </button>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </section>
        )}

        {step === 'review' && plan && (
          <section data-testid="pool-step-review" data-ok={plan.ok}>
            <p>
              {t('admin.pool.wizard.summary', {
                mode: t(`admin.pool.modes.${mode}`),
                members: members.map(nameOf).join(', '),
              })}
            </p>
            {plan.errors.length > 0 && (
              <ul className="fd-alert" role="alert" data-testid="pool-plan-errors">
                {plan.errors.map((e) => (
                  <li key={e}>{t(`admin.pool.planError.${e}`)}</li>
                ))}
              </ul>
            )}
            {plan.warnings.length > 0 && (
              <ul className="fd-hint" data-testid="pool-plan-warnings">
                {plan.warnings.map((w) => (
                  <li key={w}>{t(`admin.pool.planWarning.${w}`)}</li>
                ))}
              </ul>
            )}
            <ul data-testid="pool-plan-volumes">
              <li>
                {t('admin.pool.wizard.moves', {
                  count: plan.moves.blobs,
                  size: gb(plan.moves.bytes, lng),
                })}
              </li>
              <li>
                {t('admin.pool.wizard.newCopies', {
                  count: plan.copies.blobs,
                  size: gb(plan.copies.bytes, lng),
                })}
              </li>
              <li>
                {t('admin.pool.wizard.removals', {
                  count: plan.removals.blobs,
                  size: gb(plan.removals.bytes, lng),
                })}
              </li>
              <li>{t('admin.pool.wizard.usableAfter', { size: gb(plan.usableBytes, lng) })}</li>
            </ul>
            <p className="fd-hint">{t('admin.pool.wizard.safety')}</p>
          </section>
        )}

        {step === 'confirm' && (
          <section data-testid="pool-step-confirm">
            <p>{t('admin.pool.wizard.confirmHelp')}</p>
            <Field
              label={t('admin.reset.password')}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <Field
              label={t('totp.code')}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              required
            />
          </section>
        )}

        <ErrorAlert message={error} />
        {busy && <Spinner label={t('settings.working')} />}
        <div className="fd-actions">
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          {step !== 'disks' && (
            <button
              type="button"
              className="fd-button fd-button--text"
              onClick={() => setStep(steps[steps.indexOf(step) - 1]!)}
            >
              {t('admin.pool.wizard.back')}
            </button>
          )}
          {step === 'disks' && (
            <button
              type="button"
              className="fd-button"
              disabled={members.length === 0}
              onClick={() => setStep('mode')}
            >
              {t('admin.pool.wizard.next')}
            </button>
          )}
          {step === 'mode' && (
            <button
              type="button"
              className="fd-button"
              disabled={busy}
              onClick={() => void review()}
            >
              {t('admin.pool.wizard.next')}
            </button>
          )}
          {step === 'review' && (
            <button
              type="button"
              className="fd-button"
              disabled={!plan?.ok}
              onClick={() => setStep('confirm')}
            >
              {t('admin.pool.wizard.next')}
            </button>
          )}
          {step === 'confirm' && (
            <button
              type="button"
              className="fd-button fd-button--danger"
              disabled={busy || !password || code.length !== 6}
              onClick={() => void apply()}
            >
              {t('admin.pool.wizard.apply')}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
