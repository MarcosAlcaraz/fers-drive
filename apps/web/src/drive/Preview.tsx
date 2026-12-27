import {
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../components/Form';
import { highlight } from '../previews/highlight';
import { PREVIEW_LIMITS } from '../previews/limits';
import type { PdfDocument } from '../previews/pdf';
import type { ThumbnailService } from '../previews/thumbs';
import { type FileSource, openFile } from '../transfer/download';
import { type MediaSource_, openMedia } from '../transfer/sw-bridge';
import { FileIcon } from './icons';
import { MediaView } from './MediaView';
import { extensionOf, formatBytes, imageMime, kindOf, previewKindOf } from './fileTypes';
import type { DriveStore } from './store';

/**
 * Árbol del que previsualizar: «Mi unidad» o el de un enlace público (change 11). Sin
 * `DriveStore`, no hay vídeo ni audio por el Service Worker: se ofrece descargar.
 */
export type PreviewSource = FileSource & {
  peekName(id: string): string | null | undefined;
};

/** Topes del visor: original de una imagen y texto. Por encima, la vista previa de 1024 px. */
export const PREVIEW_IMAGE_MAX = 32 * 2 ** 20;
export const PREVIEW_TEXT_MAX = 2 ** 20;

type State =
  | { kind: 'loading' }
  | { kind: 'image'; url: string; reduced: boolean }
  | { kind: 'text'; text: string; ext: string }
  | { kind: 'pdf'; doc: PdfDocument }
  | { kind: 'media'; source: MediaSource_ }
  | { kind: 'none'; reason: 'type' | 'size' | 'error' | 'playback'; message?: string };

const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8];

/**
 * Visor a pantalla completa (change 06, ampliado en el 13). El contenido se descifra en el worker y
 * nunca se interpreta como HTML: imágenes (SVG incluido) como `<img>` desde un blob, con zoom; PDF
 * pintado en un canvas por pdf.js, página a página; texto como texto (resaltado básico con nodos de
 * texto); vídeo y audio por el Service Worker de streaming. Mientras se descifra el original, la
 * vista previa cifrada de 1024 px (si existe) se ve al momento.
 */
export function Preview({
  store,
  thumbs,
  id,
  siblings,
  onNavigate,
  onClose,
  onDownload,
  onOpenWith,
  onRegenerate,
}: {
  store: DriveStore | PreviewSource;
  thumbs?: ThumbnailService;
  id: string;
  siblings: string[];
  onNavigate: (id: string) => void;
  onClose: () => void;
  onDownload: (id: string) => void;
  /** «Abrir con…» (solo en la app nativa). */
  onOpenWith?: (id: string) => void;
  /** «Regenerar vista previa» (solo el dueño, B1). */
  onRegenerate?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [loaded, setLoaded] = useState<{ id: string; state: State; name: string } | null>(null);
  const [placeholder, setPlaceholder] = useState<{ id: string; url: string } | null>(null);
  const state: State = loaded?.id === id ? loaded.state : { kind: 'loading' };
  const peeked = store.peekName(id);
  const name =
    loaded?.id === id
      ? loaded.name
      : peeked === undefined
        ? '…'
        : (peeked ?? t('drive.unreadable'));
  const ref = useRef<HTMLDivElement>(null);
  const index = siblings.indexOf(id);
  const prev = index > 0 ? siblings[index - 1] : undefined;
  const next = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : undefined;
  // Zoom y página son de cada archivo: al navegar a otro vuelven a 1.
  const [zoomOf, setZoomOf] = useState({ id, value: 1 });
  const [pageOf, setPageOf] = useState({ id, value: 1 });
  const zoom = zoomOf.id === id ? zoomOf.value : 1;
  const page = pageOf.id === id ? pageOf.value : 1;
  const setZoom = (v: number | ((z: number) => number)) =>
    setZoomOf((s) => {
      const cur = s.id === id ? s.value : 1;
      return { id, value: typeof v === 'function' ? v(cur) : v };
    });
  const setPage = (v: number | ((p: number) => number)) =>
    setPageOf((s) => {
      const cur = s.id === id ? s.value : 1;
      return { id, value: typeof v === 'function' ? v(cur) : v };
    });

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | null = null;
    const abort = new AbortController();
    // Vista previa reducida al momento (si la hay): la URL es de la caché de miniaturas.
    if (thumbs) {
      void thumbs.load(id, 'preview').then((url) => {
        if (!cancelled && url) setPlaceholder({ id, url });
      });
    }
    void (async () => {
      const decrypted = (await store.name(id)) ?? null;
      if (cancelled) return;
      const shown = decrypted ?? t('drive.unreadable');
      const setState = (next: State) => setLoaded({ id, state: next, name: shown });
      const pk = previewKindOf(decrypted);
      try {
        if (pk === 'media' && 'keyring' in store) {
          const source = await openMedia(store, id, undefined, abort.signal);
          if (cancelled) return source.close();
          cleanup = () => source.close();
          setState({ kind: 'media', source });
          return;
        }
        if (pk === 'none' || pk === 'media') {
          // Sin visor para el tipo: la vista previa reducida, si existe (p. ej. HEIC o vídeo).
          const url = thumbs ? await thumbs.load(id, 'preview') : null;
          if (cancelled) return;
          setState(url ? { kind: 'image', url, reduced: true } : { kind: 'none', reason: 'type' });
          return;
        }
        const file = await openFile(store, id);
        const max =
          pk === 'image'
            ? PREVIEW_IMAGE_MAX
            : pk === 'pdf'
              ? PREVIEW_LIMITS.pdfMaxBytes
              : PREVIEW_TEXT_MAX;
        if (file.size > max) {
          await file.close();
          const url = pk === 'image' && thumbs ? await thumbs.load(id, 'preview') : null;
          if (!cancelled) {
            setState(
              url ? { kind: 'image', url, reduced: true } : { kind: 'none', reason: 'size' },
            );
          }
          return;
        }
        const bytes = await new Response(file.stream()).arrayBuffer();
        if (cancelled) return;
        if (pk === 'image') {
          const url = URL.createObjectURL(new Blob([bytes], { type: imageMime(decrypted ?? '') }));
          cleanup = () => URL.revokeObjectURL(url);
          setState({ kind: 'image', url, reduced: false });
        } else if (pk === 'pdf') {
          const { closePdf, openPdf } = await import('../previews/pdf');
          const doc = await openPdf(new Uint8Array(bytes));
          if (cancelled) {
            void closePdf(doc);
            return;
          }
          cleanup = () => void closePdf(doc);
          setState({ kind: 'pdf', doc });
        } else {
          setState({
            kind: 'text',
            text: new TextDecoder().decode(bytes),
            ext: extensionOf(decrypted ?? ''),
          });
        }
      } catch (e) {
        if (cancelled) return;
        // Sin Service Worker, un vídeo grande no cabe en memoria: no es un fallo al guardar.
        const tooLarge =
          pk === 'media' && (e as { code?: unknown } | null)?.code === 'too_large_for_browser';
        setState(
          tooLarge
            ? { kind: 'none', reason: 'size' }
            : { kind: 'none', reason: 'error', message: errorMessage(e) },
        );
      }
    })();
    return () => {
      cancelled = true;
      abort.abort();
      cleanup?.();
      // Lo cargado ya está cerrado: al volver a este archivo antes de que cargue el otro no sirve.
      setLoaded((l) => (l?.id === id ? null : l));
    };
    // errorMessage/t cambian con el idioma; no hace falta volver a descifrar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, id, thumbs]);

  useEffect(() => {
    const prevFocus = document.activeElement;
    ref.current?.querySelector<HTMLElement>('.fd-preview__close')?.focus();
    return () => {
      if (prevFocus instanceof HTMLElement && prevFocus.isConnected) prevFocus.focus();
    };
  }, []);

  const node = store.nodes.get(id);
  const kind = kindOf('file', store.peekName(id) ?? null);
  const isImage = state.kind === 'image';
  const pages = state.kind === 'pdf' ? state.doc.numPages : 0;
  const zoomBy = (dir: 1 | -1) =>
    setZoom((z) => {
      const i = ZOOMS.indexOf(z);
      return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? 0 : i) + dir))]!;
    });
  const shownPlaceholder = state.kind === 'loading' && placeholder?.id === id ? placeholder : null;
  const playback = state.kind === 'media' || (state.kind === 'none' && state.reason === 'playback');
  const actions = (
    <>
      <button type="button" className="fd-button" onClick={() => onDownload(id)}>
        <Download size={18} aria-hidden="true" />
        {t('drive.download')}
      </button>
      {onOpenWith && playback && (
        <button
          type="button"
          className="fd-button fd-button--tonal"
          onClick={() => onOpenWith(id)}
          data-testid="preview-open-with"
        >
          {t('native.openWith')}
        </button>
      )}
    </>
  );
  return (
    <div
      ref={ref}
      className="fd-preview"
      role="dialog"
      aria-modal="true"
      aria-label={t('explorer.preview.label', { name })}
      data-testid="preview"
      data-via={state.kind === 'media' ? state.source.via : undefined}
      data-state={state.kind}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
        else if (e.key === 'ArrowLeft' && prev && state.kind !== 'media') onNavigate(prev);
        else if (e.key === 'ArrowRight' && next && state.kind !== 'media') onNavigate(next);
        else if (isImage && (e.key === '+' || e.key === '=')) zoomBy(1);
        else if (isImage && e.key === '-') zoomBy(-1);
        else if (isImage && e.key === '0') setZoom(1);
        else if (pages && e.key === 'PageDown') setPage((p) => Math.min(pages, p + 1));
        else if (pages && e.key === 'PageUp') setPage((p) => Math.max(1, p - 1));
      }}
    >
      <div className="fd-preview__bar">
        <button
          type="button"
          className="fd-icon-button fd-icon-button--on-dark fd-preview__close"
          aria-label={t('explorer.close')}
          title={t('explorer.close')}
          onClick={onClose}
        >
          <X size={22} aria-hidden="true" />
        </button>
        <FileIcon kind={kind} />
        <span className="fd-preview__name" data-testid="preview-name">
          {name}
        </span>
        {isImage && (
          <span className="fd-preview__tools" role="group" aria-label={t('preview.zoom')}>
            <button
              type="button"
              className="fd-icon-button fd-icon-button--on-dark"
              aria-label={t('preview.zoomOut')}
              title={t('preview.zoomOut')}
              disabled={zoom === ZOOMS[0]}
              onClick={() => zoomBy(-1)}
            >
              <ZoomOut size={20} aria-hidden="true" />
            </button>
            <span className="fd-preview__zoom-level" data-testid="zoom-level" aria-live="polite">
              {Math.round(zoom * 100)} %
            </span>
            <button
              type="button"
              className="fd-icon-button fd-icon-button--on-dark"
              aria-label={t('preview.zoomIn')}
              title={t('preview.zoomIn')}
              disabled={zoom === ZOOMS[ZOOMS.length - 1]}
              onClick={() => zoomBy(1)}
              data-testid="zoom-in"
            >
              <ZoomIn size={20} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="fd-icon-button fd-icon-button--on-dark"
              aria-label={t('preview.fit')}
              title={t('preview.fit')}
              onClick={() => setZoom(1)}
            >
              <Maximize size={20} aria-hidden="true" />
            </button>
          </span>
        )}
        {onRegenerate && (
          <button
            type="button"
            className="fd-icon-button fd-icon-button--on-dark"
            aria-label={t('preview.regenerate')}
            title={t('preview.regenerate')}
            onClick={() => onRegenerate(id)}
            data-testid="preview-regenerate"
          >
            <RefreshCw size={20} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="fd-icon-button fd-icon-button--on-dark"
          aria-label={t('drive.download')}
          title={t('drive.download')}
          onClick={() => onDownload(id)}
        >
          <Download size={22} aria-hidden="true" />
        </button>
      </div>
      <div className="fd-preview__stage">
        {prev && (
          <button
            type="button"
            className="fd-preview__nav fd-preview__nav--prev"
            aria-label={t('explorer.preview.prev')}
            onClick={() => onNavigate(prev)}
          >
            <ChevronLeft size={32} aria-hidden="true" />
          </button>
        )}
        {state.kind === 'loading' &&
          (shownPlaceholder ? (
            <img
              className="fd-preview__img fd-preview__img--placeholder"
              src={shownPlaceholder.url}
              alt={name}
              data-testid="preview-placeholder"
            />
          ) : (
            <p className="fd-progress fd-preview__msg" role="status">
              <span className="fd-spinner" aria-hidden="true" />
              {t('explorer.preview.decrypting')}
            </p>
          ))}
        {state.kind === 'image' && (
          <ZoomableImage url={state.url} alt={name} zoom={zoom} reduced={state.reduced} />
        )}
        {state.kind === 'pdf' && <PdfPage doc={state.doc} page={page} onPage={setPage} />}
        {state.kind === 'text' && <TextView text={state.text} ext={state.ext} />}
        {state.kind === 'media' && 'keyring' in store && (
          <MediaView
            key={state.source.url}
            source={state.source}
            poster={placeholder?.id === id ? placeholder.url : undefined}
            actions={actions}
            reopen={(versionId) => openMedia(store, id, versionId)}
            onFail={(failure) => {
              state.source.close();
              setLoaded({
                id,
                name,
                state: {
                  kind: 'none',
                  reason: 'playback',
                  message:
                    failure.reason === 'unsupported'
                      ? t('explorer.preview.unsupported')
                      : errorMessage(failure.error),
                },
              });
            }}
          />
        )}
        {state.kind === 'none' && (
          <div className="fd-preview__none">
            {state.reason === 'playback' && placeholder?.id === id ? (
              <img className="fd-preview__frame" src={placeholder.url} alt="" />
            ) : (
              <FileIcon kind={kind} size={96} />
            )}
            <p role={state.reason === 'playback' ? 'alert' : undefined}>
              {state.reason === 'size'
                ? t('explorer.preview.tooLarge')
                : state.reason === 'error' || state.reason === 'playback'
                  ? (state.message ?? t('errors.generic'))
                  : t('explorer.preview.unavailable')}
            </p>
            {node && <p className="fd-hint">{formatBytes(node.cipherBytes, i18n.language)}</p>}
            {actions}
          </div>
        )}
        {next && (
          <button
            type="button"
            className="fd-preview__nav fd-preview__nav--next"
            aria-label={t('explorer.preview.next')}
            onClick={() => onNavigate(next)}
          >
            <ChevronRight size={32} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Imagen con zoom: a 100 % se ajusta a la pantalla; al ampliar, el ancho se fija por CSSOM (CSP
 * `style-src 'self'`) y el contenedor se desplaza para recorrerla.
 */
function ZoomableImage({
  url,
  alt,
  zoom,
  reduced,
}: {
  url: string;
  alt: string;
  zoom: number;
  reduced: boolean;
}) {
  const { t } = useTranslation();
  const img = useRef<HTMLImageElement>(null);
  const fitted = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = img.current;
    if (!el) return;
    if (zoom === 1) {
      el.style.width = '';
      fitted.current = null;
      return;
    }
    fitted.current ??= el.getBoundingClientRect().width;
    el.style.width = `${Math.round(fitted.current * zoom)}px`;
  }, [zoom, url]);
  return (
    <div className={`fd-preview__zoom${zoom > 1 ? ' fd-preview__zoom--on' : ''}`}>
      <img
        ref={img}
        className="fd-preview__img"
        src={url}
        alt={alt}
        data-testid="preview-image"
        data-reduced={reduced ? 'true' : undefined}
        draggable={false}
      />
      {reduced && <p className="fd-preview__note">{t('preview.reduced')}</p>}
    </div>
  );
}

/** Una página del PDF en un canvas (pdf.js), con paginación. */
function PdfPage({
  doc,
  page,
  onPage,
}: {
  doc: PdfDocument;
  page: number;
  onPage: (n: number) => void;
}) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const el = canvas.current;
    if (!el) return;
    const ctrl = new AbortController();
    setError(false);
    const edge = Math.min(
      2400,
      Math.max(window.innerWidth, window.innerHeight) * (window.devicePixelRatio || 1),
    );
    void import('../previews/pdf')
      .then(({ renderPdfPage }) => renderPdfPage(doc, page, edge, el, ctrl.signal))
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
      // B5: al cambiar de página se cancela el render anterior (pdf.js no admite dos a la vez).
      ctrl.abort();
    };
  }, [doc, page]);
  const pages = doc.numPages;
  return (
    <div className="fd-preview__pdf">
      <canvas
        ref={canvas}
        className="fd-preview__canvas"
        data-testid="preview-pdf"
        aria-label={t('preview.page', { page, pages })}
        role="img"
      />
      {error && <p className="fd-alert">{t('preview.pdfError')}</p>}
      <div className="fd-preview__pager" role="group" aria-label={t('preview.pages')}>
        <button
          type="button"
          className="fd-icon-button fd-icon-button--on-dark"
          aria-label={t('preview.prevPage')}
          title={t('preview.prevPage')}
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
        <span data-testid="pdf-page">{t('preview.page', { page, pages })}</span>
        <button
          type="button"
          className="fd-icon-button fd-icon-button--on-dark"
          aria-label={t('preview.nextPage')}
          title={t('preview.nextPage')}
          disabled={page >= pages}
          onClick={() => onPage(page + 1)}
          data-testid="pdf-next"
        >
          <ChevronRight size={20} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** Texto plano con resaltado básico: cada fragmento es un nodo de texto con una clase. */
function TextView({ text, ext }: { text: string; ext: string }) {
  const tokens = highlight(text, ext);
  return (
    <pre className="fd-preview__text" data-testid="preview-text" tabIndex={0}>
      {tokens.map((tok, i) =>
        tok.kind === 'plain' ? (
          tok.text
        ) : (
          <span key={i} className={`fd-code--${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
    </pre>
  );
}
