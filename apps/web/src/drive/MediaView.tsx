import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type MediaSource_, mediaReadable } from '../transfer/sw-bridge';

/** Veces seguidas que se vuelve a abrir el stream sin que la reproducción avance. */
export const MAX_REOPENS = 2;
/** Avance (s) que demuestra que la reapertura funcionó. */
const PROGRESS = 1;

/**
 * La app nativa la activa mientras está bloqueada o se ve otra cuenta, y avisa con el evento del
 * mismo nombre: nada arranca solo hasta que se quite, ni lo que estaba a medio abrir.
 */
const HOLD = 'fdMediaHold';
const held = () => (window as unknown as Record<string, unknown>)[HOLD] === true;

/** `unsupported`: el contenido llega, pero no se puede decodificar. `error`: no llega. */
export type MediaFailure = { reason: 'unsupported' } | { reason: 'error'; error: unknown };

/**
 * Reproductor de vídeo y audio del visor. El Service Worker guarda los streams solo en memoria y
 * los olvida (10 min sin uso, o si el navegador lo detiene): al fallar, se abre otro de la misma
 * versión y se sigue en el mismo punto. `source` es de quien lo abrió; los reabiertos, de aquí.
 */
export function MediaView({
  source,
  poster,
  actions,
  reopen,
  onFail,
}: {
  source: MediaSource_;
  poster?: string;
  /** Descargar y abrir con otra app, junto al aviso de que solo hay sonido. */
  actions?: ReactNode;
  /** Abre otra vez la misma versión del archivo. */
  reopen: (versionId: string) => Promise<MediaSource_>;
  onFail: (failure: MediaFailure) => void;
}) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState(source);
  const [ready, setReady] = useState(false);
  const [soundOnly, setSoundOnly] = useState(false);
  const isVideo = source.mime.startsWith('video/');
  const alive = useRef(true);
  const reopened = useRef<MediaSource_ | null>(null);
  // Lo que hay que restaurar tras reabrir. `restoring`: los eventos del cambio de `src` no cuentan.
  const play = useRef({
    position: 0,
    rate: 1,
    wanted: true,
    known: false,
    restoring: false,
    recovering: false,
    attempts: 0,
    from: 0,
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      reopened.current?.close();
      reopened.current = null;
    };
  }, []);

  useEffect(() => {
    const hold = () => {
      play.current.wanted = false;
    };
    window.addEventListener(HOLD, hold);
    return () => window.removeEventListener(HOLD, hold);
  }, []);

  const recover = useCallback(async () => {
    const p = play.current;
    if (p.recovering) return;
    p.recovering = true;
    try {
      const readable = await mediaReadable(current);
      if (!alive.current) return;
      // Nunca llegó a abrirse y los bytes se leen bien: es el formato.
      if ((readable && !p.known) || current.via === 'blob' || p.attempts >= MAX_REOPENS) {
        onFail(
          readable || current.via === 'blob'
            ? { reason: 'unsupported' }
            : { reason: 'error', error: new Error('media_unreadable') },
        );
        return;
      }
      p.attempts++;
      p.from = p.position;
      const next = await reopen(current.versionId);
      if (!alive.current) return next.close();
      current.close();
      reopened.current = next;
      p.restoring = true;
      setReady(false);
      setCurrent(next);
    } catch (error) {
      if (alive.current) onFail({ reason: 'error', error });
    } finally {
      p.recovering = false;
    }
  }, [current, reopen, onFail]);

  const events = {
    onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = e.currentTarget;
      const p = play.current;
      p.known = true;
      if (p.position > 0) el.currentTime = p.position;
      el.playbackRate = p.rate;
      p.restoring = false;
      setReady(true);
      // Sin `autoPlay`: al reabrir arrancaría un vídeo que estaba en pausa.
      if (held()) p.wanted = false;
      if (p.wanted) {
        el.play()?.catch((error: unknown) => {
          // El navegador exige un gesto: queda en pausa con sus controles.
          if (error instanceof DOMException && error.name === 'NotAllowedError') p.wanted = false;
        });
      }
    },
    onLoadedData: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (isVideo) setSoundOnly((e.currentTarget as HTMLVideoElement).videoWidth === 0);
    },
    onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const p = play.current;
      if (p.restoring || p.recovering || e.currentTarget.error) return;
      p.position = e.currentTarget.currentTime;
      if (Math.abs(p.position - p.from) >= PROGRESS) p.attempts = 0;
    },
    onSeeking: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const p = play.current;
      if (p.restoring) return;
      // Saltar no es avanzar: el límite de reintentos cuenta desde aquí.
      p.position = e.currentTarget.currentTime;
      p.from = p.position;
    },
    onRateChange: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (!play.current.restoring) play.current.rate = e.currentTarget.playbackRate;
    },
    onPlay: () => {
      play.current.wanted = true;
    },
    onPause: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const p = play.current;
      if (!p.restoring && !p.recovering && !e.currentTarget.error) p.wanted = false;
    },
    onError: () => void recover(),
  };

  if (!isVideo) {
    return (
      <audio
        className="fd-preview__audio"
        src={current.url}
        controls
        data-testid="media-element"
        {...events}
      />
    );
  }
  return (
    <div className="fd-preview__video">
      {soundOnly && (
        <div className="fd-preview__notice" role="status" data-testid="media-sound-only">
          <p>{t('explorer.preview.soundOnly')}</p>
          {actions}
        </div>
      )}
      <video
        className={soundOnly ? 'fd-preview__audio fd-preview__sound' : 'fd-preview__media'}
        src={current.url}
        poster={poster}
        controls
        playsInline
        data-testid="media-element"
        onResize={(e) => {
          if (e.currentTarget.videoWidth > 0) setSoundOnly(false);
        }}
        {...events}
      />
      {!ready && (
        <span
          className="fd-preview__waiting"
          role="status"
          aria-label={t('explorer.preview.loading')}
        >
          <span className="fd-spinner" aria-hidden="true" />
        </span>
      )}
    </div>
  );
}
