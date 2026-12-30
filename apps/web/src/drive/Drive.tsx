/**
 * Explorador de «Mi unidad» (change 06): distribución e interacción al estilo de Drive con
 * identidad propia. Nombres y metadatos se descifran en el worker y se leen de las cachés
 * síncronas del `DriveStore`; el servidor nunca ve ni nombres ni contenido.
 */
import type { FileVersion, SyncNode, Usage } from '@fers-drive/shared';
import {
  CheckCheck,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  EllipsisVertical,
  Eye,
  FolderInput,
  FolderPlus,
  FolderUp,
  FileUp,
  Info,
  LayoutGrid,
  List,
  LogOut,
  Menu as MenuIcon,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Share2,
  Star,
  StarOff,
  Trash,
  X,
} from 'lucide-react';
import {
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useLocation, useNavigate, useNavigationType } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { useErrorMessage } from '../components/Form';
import { type DuplicateQuestion, DuplicateDialog, UploadTray } from '../transfer/components';
import { type NativeSaveMode, downloadFile, downloadZip } from '../transfer/download';
import { IncomingShares } from '../native/IncomingShares';
import { useNative } from '../native/useNative';
import {
  type DuplicateChoice,
  type PickedFile,
  type PlannedFile,
  filesFromDataTransfer,
  filesFromInput,
  planUploads,
  resolvePlan,
} from '../transfer/pick';
import { keepBothName } from '../transfer/uploader';
import { DetailsPanel } from './DetailsPanel';
import { ShareDialog } from './ShareDialog';
import { ItemsView, type ItemsViewHandle, type Layout, type Row, type Section } from './ItemsView';
import { Preview } from './Preview';
import { Sidebar, VIEW_PATHS, type ViewKind } from './Sidebar';
import { ConfirmDialog, MoveDialog, NameDialog, ShortcutsDialog } from './dialogs';
import {
  baseNameLength,
  estimatePlainSize,
  formatBytes,
  formatDate,
  formatDateLong,
  kindOf,
  trashDaysLeft,
} from './fileTypes';
import { EmptyIllustration, type EmptyKind } from './icons';
import { SEARCH_INPUT_ID, useSearch } from './search';
import { parseSearchState, searchTarget } from './searchParams';
import { highlightRanges, tokenize } from './searchIndex';
import { SearchChips, locationText, useIndexTick } from './searchUi';
import {
  type DetailsPin,
  EMPTY_SELECTION,
  type Selection,
  detailsTarget,
  keyboardMove,
  neighbour,
  pruneSelection,
  selectAll,
  toggleFocused,
} from './selection';
import { driveSession } from './session';
import { Thumb } from '../previews/Thumb';
import { isTextField, shortcutFor } from './shortcuts';
import { DEFAULT_SORT, type SortKey, type SortSpec, nextSort, sortItems } from './sort';
import type { DriveStore, DroppedGrant } from './store';
import { Menu, type MenuAnchor, type MenuEntry, ToastHost, useToasts } from './ui';

/** Resultados que se muestran como mucho (la lista es virtual; el contador dice el total). */
const SEARCH_LIMIT = 2000;
/** Orden por relevancia (ninguna columna marcada): la página de resultados empieza así. */
const RELEVANCE_SORT = { key: 'relevance', dir: 'desc' } as unknown as SortSpec;
const NO_META = (): void => undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseRoute(pathname: string): { view: ViewKind; folderId: string | null } | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/') return { view: 'drive', folderId: null };
  const folder = /^\/folders\/([^/]+)$/.exec(path);
  if (folder) return UUID.test(folder[1]!) ? { view: 'drive', folderId: folder[1]! } : null;
  for (const view of ['recent', 'starred', 'shared', 'trash', 'search'] as const) {
    if (path === VIEW_PATHS[view]) return { view, folderId: null };
  }
  return null;
}

// --- Preferencias de vista (localStorage) -------------------------------------------------

function readPref<T>(key: string, fallback: T, valid: (v: unknown) => v is T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Sin almacenamiento: la preferencia dura lo que la pestaña.
  }
}

const isLayout = (v: unknown): v is Layout => v === 'list' || v === 'grid';
const isSort = (v: unknown): v is SortSpec =>
  typeof v === 'object' &&
  v !== null &&
  ['name', 'modified', 'size'].includes((v as SortSpec).key) &&
  ['asc', 'desc'].includes((v as SortSpec).dir);

// --- Descifrado progresivo -----------------------------------------------------------------

/** Pide los nombres que falten y devuelve un contador que sube al llegar (lecturas síncronas). */
function useNameTick(store: DriveStore, ids: string[], version: number): number {
  const [tick, setTick] = useState(0);
  // La versión del árbol entra en la clave: un renombrado o un movimiento cambian el sobre.
  const key = `${version}:${ids.join(',')}`;
  useEffect(() => {
    let cancelled = false;
    const missing = ids.filter((id) => store.peekName(id) === undefined);
    if (missing.length === 0) return;
    void (async () => {
      for (let i = 0; i < missing.length; i += 200) {
        await Promise.all(missing.slice(i, i + 200).map((id) => store.name(id)));
        if (cancelled) return;
        setTick((x) => x + 1);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `key` resume `ids`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);
  return tick;
}

/** Cola de metadatos (tamaño exacto) de los archivos visibles, 4 a la vez. */
class MetaQueue {
  private queue: string[] = [];
  private running = 0;
  constructor(
    private readonly store: DriveStore,
    private readonly onLoaded: () => void,
  ) {}

  request(ids: string[]): void {
    this.queue = ids.filter(
      (id) => this.store.nodes.get(id)?.type === 'file' && this.store.peekMeta(id) === undefined,
    );
    this.pump();
  }

  private pump(): void {
    while (this.running < 4 && this.queue.length > 0) {
      const id = this.queue.shift()!;
      if (this.store.peekMeta(id) !== undefined) continue;
      this.running++;
      void this.store.meta(id).finally(() => {
        this.running--;
        this.onLoaded();
        this.pump();
      });
    }
  }
}

function useMetaLoader(store: DriveStore): [(ids: string[]) => void, number] {
  const [tick, setTick] = useState(0);
  const [queue] = useState(() => new MetaQueue(store, () => setTick((x) => x + 1)));
  const request = useCallback((ids: string[]) => queue.request(ids), [queue]);
  return [request, tick];
}

type Dialog =
  | { kind: 'newFolder'; parentId: string }
  | { kind: 'rename'; id: string }
  | { kind: 'move'; ids: string[] }
  | { kind: 'purge'; ids: string[] }
  | { kind: 'emptyTrash' }
  | { kind: 'restoreVersion'; id: string; version: FileVersion }
  | { kind: 'deleteVersion'; id: string; version: FileVersion }
  | { kind: 'share'; id: string }
  | { kind: 'leave'; shareId: string; id: string }
  | { kind: 'help' };

function dateBucket(iso: string, now: Date): 'today' | 'week' | 'month' | 'earlier' {
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) return 'today';
  const days = (now.getTime() - d.getTime()) / 86_400_000;
  if (days < 7) return 'week';
  if (days < 31) return 'month';
  return 'earlier';
}

export function Drive() {
  const { me } = useAuth();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  if (!me) return null;
  if (!route) return <Navigate to="/" replace />;
  return <Explorer userId={me.id} view={route.view} folderParam={route.folderId} />;
}

function Explorer({
  userId,
  view,
  folderParam,
}: {
  userId: string;
  view: ViewKind;
  folderParam: string | null;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const navigate = useNavigate();
  const errorMessage = useErrorMessage();
  const { store, manager, thumbs, indexer, activity } = useMemo(
    () => driveSession(userId),
    [userId],
  );
  const { setQuery } = useSearch();
  const native = useNative();
  const location = useLocation();
  const { toasts, push, dismiss } = useToasts();

  const [ready, setReady] = useState(store.rootId !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const [layout, setLayout] = useState<Layout>(() => readPref('fd.drive.layout', 'list', isLayout));
  const [sort, setSort] = useState<SortSpec>(() => readPref('fd.drive.sort', DEFAULT_SORT, isSort));
  const [showDetails, setShowDetails] = useState(() =>
    readPref('fd.drive.details', false, (v): v is boolean => typeof v === 'boolean'),
  );
  const [rawSelection, setSelection] = useState<Selection>(EMPTY_SELECTION);
  // «Detalles» pedido desde el menú de un elemento: ese elemento aunque no quede seleccionado.
  const [detailsPin, setDetailsPin] = useState<DetailsPin | null>(null);
  const [menu, setMenu] = useState<{
    anchor: MenuAnchor;
    entries: MenuEntry[];
    label: string;
  } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [question, setQuestion] = useState<DuplicateQuestion | null>(null);
  const [fileDrag, setFileDrag] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [crumbDrop, setCrumbDrop] = useState<string | null>(null);
  const dragDepth = useRef(0);
  const list = useRef<ItemsViewHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<string | null>(null);

  // --- Carga y sincronización ------------------------------------------------------------
  const rotationsChecked = useRef(false);
  /** Intenciones de rotar sobre algo que el servidor ya no muestra (Media 1): hasta descartarlas. */
  const [missingRotations, setMissingRotations] = useState<string[]>([]);
  /** Baja 3: qué accesos no se mantuvieron al rotar y por qué. */
  const notifyDropped = useCallback(
    (dropped: DroppedGrant[]) => {
      if (dropped.length === 0) return;
      push({
        message: t('share.toast.droppedPending', {
          count: dropped.length,
          list: dropped
            .map((d) => `${d.username} (${t(`share.dropReason.${d.reason}`)})`)
            .join('; '),
        }),
        kind: 'error',
      });
    },
    [push, t],
  );
  useEffect(() => store.onDropped(notifyDropped), [store, notifyDropped]);
  const load = useCallback(() => {
    store.sync().then(
      () => {
        setReady(true);
        bump();
        void manager.restore().catch(() => undefined);
        // Rotaciones de claves que quedaron a medias al quitar un acceso (change 10).
        if (!rotationsChecked.current) {
          rotationsChecked.current = true;
          store.runPendingRotations().then(
            async ({ done, unconfirmed, missing, failed, dropped }) => {
              setMissingRotations(missing);
              if (done > 0) push({ message: t('share.toast.rotatedPending', { count: done }) });
              notifyDropped(dropped);
              // Baja 4: un fallo no corta las demás; se resumen todos.
              if (failed.length > 0) {
                const names = await Promise.all(failed.map((f) => store.name(f.id)));
                push({
                  message: t('share.toast.rotationsFailed', {
                    names: names.map((x) => `«${x ?? '—'}»`).join(', '),
                    reasons: [
                      ...new Set(
                        failed.map((f) =>
                          errorMessage(Object.assign(new Error(f.code), { code: f.code })),
                        ),
                      ),
                    ].join(' '),
                  }),
                  kind: 'error',
                });
              }
              // Pedidas por el servidor sin constar aquí (A1): solo se avisa; el dueño decide
              // desde «Compartir» de esa carpeta.
              if (unconfirmed.length > 0) {
                const names = await Promise.all(unconfirmed.map((id) => store.name(id)));
                push({
                  message: t('share.toast.rotationUnconfirmed', {
                    names: names.map((x) => `«${x ?? '—'}»`).join(', '),
                  }),
                  kind: 'error',
                });
              }
            },
            (e: unknown) =>
              push({ message: `${t('share.rotationFailed')} ${errorMessage(e)}`, kind: 'error' }),
          );
        }
      },
      (e: unknown) => setLoadError(errorMessage(e)),
    );
  }, [store, manager, bump, errorMessage, notifyDropped, push, t]);
  useEffect(() => {
    load();
    // Solo al montar (o cambiar de usuario).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);
  useEffect(() => store.subscribe(bump), [store, bump]);
  useEffect(() => manager.onComplete(() => bump()), [manager, bump]);

  // Uso y cuota del servidor (incluye subidas en curso): se pide al cambiar el árbol o la bandeja.
  const [usage, setUsage] = useState<Usage | null>(null);
  const [uploadTick, setUploadTick] = useState(0);
  useEffect(() => manager.subscribe(() => setUploadTick((n) => n + 1)), [manager]);
  const localUsage = useMemo(() => {
    void version;
    return store.usage();
  }, [store, version]);
  const uploadStatus = useMemo(() => {
    void uploadTick;
    return manager
      .snapshot()
      .map((task) => `${task.id}:${task.status}`)
      .join(',');
  }, [manager, uploadTick]);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      store.usageInfo().then(
        (u) => {
          if (!cancelled) setUsage(u);
        },
        () => undefined,
      );
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [store, localUsage, uploadStatus]);

  // Al cambiar de carpeta o vista: sin selección, sin búsqueda, sin menú.
  const place = `${view}:${folderParam ?? ''}`;
  const [lastPlace, setLastPlace] = useState(place);
  if (lastPlace !== place) {
    setLastPlace(place);
    setSelection(EMPTY_SELECTION);
    setDetailsPin(null);
    setMenu(null);
    setDrawer(false);
  }
  // Página de resultados (change 12): consulta y filtros en el estado del historial, no en la URL.
  const searchState = useMemo(
    () => (view === 'search' ? parseSearchState(location.state) : null),
    [view, location.state],
  );
  const searchQ = searchState?.q ?? '';
  /** La papelera, o resultados de búsqueda en la papelera: mismas acciones (restaurar, eliminar). */
  const trashLike = view === 'trash' || searchState?.filters.location === 'trash';
  const trashActionable = (ids: string[]) =>
    ids.length > 0 &&
    ids.every((id) => !store.isForeign(id) && Boolean(store.nodes.get(id)?.trashedAt));
  useEffect(() => {
    setQuery(searchQ);
  }, [place, searchQ, setQuery]);
  const indexTick = useIndexTick(indexer);
  const [activityTick, setActivityTick] = useState(0);
  useEffect(() => activity.subscribe(() => setActivityTick((x) => x + 1)), [activity]);
  const [results, setResults] = useState<{ ids: string[]; total: number }>({ ids: [], total: 0 });
  const [searchSort, setSearchSort] = useState<SortSpec | null>(null);
  const [lastSearch, setLastSearch] = useState(searchState);
  if (lastSearch !== searchState) {
    setLastSearch(searchState);
    setSearchSort(null);
  }
  useEffect(() => {
    if (!searchState) return;
    const ctrl = new AbortController();
    indexer
      .search(searchState.q, searchState.filters, { signal: ctrl.signal, limit: SEARCH_LIMIT })
      // Lo que se muestra se descifra y comprueba con el store; el índice solo encuentra.
      .then(async (r) => {
        const hits = await indexer.confirm(r.hits, searchState.q, searchState.filters);
        if (ctrl.signal.aborted) return;
        setResults({
          ids: hits.map((h) => h.id),
          total: r.total - (r.hits.length - hits.length),
        });
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [searchState, indexer, indexTick, version]);

  /** Fecha de un archivo en Recientes: lo último que hizo el usuario (modificar, subir, abrir). */
  const recentAt = useCallback(
    (n: SyncNode) => {
      void activityTick;
      const opened = activity.get(n.id)?.at ?? 0;
      // De lo compartido conmigo solo cuenta lo que abrí o subí yo (no lo que cambian otros).
      const modified = store.isForeign(n.id) ? 0 : Date.parse(n.updatedAt) || 0;
      return Math.max(opened, modified);
    },
    [activity, store, activityTick],
  );

  const current = view === 'drive' ? (folderParam ?? store.rootId) : store.rootId;
  // Importaciones (change 17): al abrir una carpeta importada o que las contiene, se aceptan con
  // claves propias en segundo plano.
  useEffect(() => {
    if (view === 'drive' && current) store.autoAcceptImports(current);
  }, [store, view, current, version]);
  const currentNode = current ? store.nodes.get(current) : undefined;
  const folderMissing =
    ready &&
    view === 'drive' &&
    folderParam !== null &&
    (!currentNode || currentNode.type !== 'folder' || store.isTrashed(folderParam));

  // --- Elementos de la vista ---------------------------------------------------------------
  const nodes = useMemo<SyncNode[]>(() => {
    void version;
    if (!ready || !current) return [];
    switch (view) {
      case 'drive':
        return folderMissing ? [] : store.children(current);
      case 'recent':
        return store.allFiles().filter((n) => recentAt(n) > 0);
      case 'search':
        return results.ids.flatMap((id) => {
          const n = store.nodes.get(id);
          return n ? [n] : [];
        });
      case 'starred':
        return store.starred();
      case 'trash':
        return store.trashed();
      case 'shared':
        return store.sharedRoots();
      default:
        return [];
    }
  }, [store, view, current, ready, version, folderMissing, recentAt, results]);

  const crumbs = useMemo(() => {
    void version;
    if (view !== 'drive' || !current || folderMissing) return [];
    return [...store.ancestry(current).chain].reverse();
  }, [store, current, view, version, folderMissing]);

  const nameIds = useMemo(
    () => [
      ...nodes.map((n) => n.id),
      ...crumbs.map((n) => n.id),
      ...(store.rootId ? [store.rootId] : []),
    ],
    [nodes, crumbs, store.rootId],
  );
  const nameTick = useNameTick(store, nameIds, version);
  const [requestMeta, metaTick] = useMetaLoader(store);

  const label = useCallback(
    (id: string) => {
      const current = store.peekName(id);
      const name = current === undefined ? store.lastName(id) : current;
      return name === undefined ? '…' : (name ?? t('drive.unreadable'));
    },
    // nameTick: nombres recién descifrados; indexTick: los que descifró el índice de búsqueda.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, t, nameTick, indexTick],
  );

  const sizeOf = useCallback(
    (n: SyncNode) => {
      if (n.type === 'folder') return 0;
      return store.peekMeta(n.id)?.size ?? estimatePlainSize(n.cipherBytes);
    },
    // metaTick: tamaños exactos recién descifrados.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, metaTick],
  );

  const sections = useMemo<Section[]>(() => {
    const now = new Date();
    const toRow = (n: SyncNode): Row => {
      const name = store.peekName(n.id);
      const kind = kindOf(n.type, name ?? null, store.peekMeta(n.id)?.mime);
      const date =
        view === 'trash' && n.trashedAt
          ? n.trashedAt
          : view === 'recent'
            ? new Date(recentAt(n)).toISOString()
            : n.updatedAt;
      const dateText = formatDate(date, lang, now);
      const noteText =
        view === 'trash' && n.trashedAt && usage
          ? t('explorer.trashDaysLeft', {
              count: trashDaysLeft(n.trashedAt, usage.trashRetentionDays, now.getTime()),
            })
          : undefined;
      const sizeText = n.type === 'folder' ? '—' : formatBytes(sizeOf(n), lang);
      return {
        id: n.id,
        type: n.type,
        label: label(n.id),
        kind,
        starred: n.starred,
        shared: n.shared && !store.isForeign(n.id),
        pending: !store.isForeign(n.id) && store.isPendingReceived(n.id),
        owner: store.isForeign(n.id) ? store.ownerOf(n.id)?.username : undefined,
        dateText,
        noteText,
        sizeText,
        description: [
          t(`explorer.kinds.${kind}`),
          `${view === 'trash' ? t('explorer.columns.trashed') : t('explorer.columns.modified')}: ${dateText}`,
          noteText ?? null,
          n.type === 'file' ? sizeText : null,
          n.starred ? t('drive.starred') : null,
        ]
          .filter(Boolean)
          .join(' · '),
      };
    };
    const sortable = nodes.map((n) => ({
      node: n,
      id: n.id,
      type: n.type,
      name: store.peekName(n.id) ?? null,
      modified:
        view === 'trash' && n.trashedAt
          ? n.trashedAt
          : view === 'recent'
            ? new Date(recentAt(n)).toISOString()
            : n.updatedAt,
      size: sizeOf(n),
    }));
    if (view === 'search') {
      const tokens = tokenize(searchQ);
      const labels = {
        home: t('nav.home'),
        shared: t('explorer.viewNames.shared'),
        unknown: '…',
      };
      const ordered = searchSort ? sortItems(sortable, searchSort, lang) : sortable;
      const rows = ordered.map((s) => {
        const row = toRow(s.node);
        const where = locationText(indexer, store, s.id, labels);
        return {
          ...row,
          location: where,
          highlight: highlightRanges(row.label, tokens),
          description: `${row.description} · ${t('search.in', { path: where })}`,
        };
      });
      return [{ key: 'all', title: null, rows }];
    }
    if (view === 'recent') {
      const sorted = sortItems(sortable, { key: 'modified', dir: 'desc' }, lang);
      const rows = sorted.map((s) => toRow(s.node));
      const buckets = ['today', 'week', 'month', 'earlier'] as const;
      const byBucket = new Map<string, Row[]>(buckets.map((b) => [b, []]));
      sorted.forEach((s, i) => byBucket.get(dateBucket(s.modified, now))!.push(rows[i]!));
      return buckets.map((b) => ({
        key: b,
        title: t(`explorer.buckets.${b}`),
        rows: byBucket.get(b)!,
      }));
    }
    const rows = sortItems(sortable, sort, lang).map((s) => toRow(s.node));
    if (layout === 'list') return [{ key: 'all', title: null, rows }];
    return [
      {
        key: 'folders',
        title: t('explorer.folders'),
        rows: rows.filter((r) => r.type === 'folder'),
      },
      { key: 'files', title: t('explorer.files'), rows: rows.filter((r) => r.type === 'file') },
    ];
  }, [
    nodes,
    store,
    view,
    lang,
    sort,
    layout,
    label,
    sizeOf,
    t,
    usage,
    recentAt,
    searchQ,
    searchSort,
    indexer,
  ]);

  const order = useMemo(() => {
    const ids = sections.flatMap((s) => s.rows.map((r) => r.id));
    if (layout === 'grid') {
      // En la cuadrícula las carpetas van antes que los archivos en cada sección.
      return sections.flatMap((s) => [
        ...s.rows.filter((r) => r.type === 'folder').map((r) => r.id),
        ...s.rows.filter((r) => r.type === 'file').map((r) => r.id),
      ]);
    }
    return ids;
  }, [sections, layout]);

  // Lo que deja de verse (cambio de carpeta, borrados, filtro) sale de la selección.
  const selection = useMemo(() => pruneSelection(rawSelection, order), [rawSelection, order]);

  const selectedIds = useMemo(
    () => order.filter((id) => selection.selected.has(id)),
    [order, selection.selected],
  );
  // «Detalles» fijado desde un menú: se descarta (no solo se ignora) en cuanto la selección deja de
  // ser la de entonces. Si no, volver a «nada seleccionado» (otra carpeta, quitar la selección)
  // reviviría un objetivo viejo.
  if (detailsPin && detailsPin.selected !== selection.selected) setDetailsPin(null);
  const selectionRef = useRef(selection);
  useLayoutEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  // --- Acciones ----------------------------------------------------------------------------
  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (e) {
        push({ message: errorMessage(e), kind: 'error' });
        await store.sync().catch(() => undefined);
      }
      bump();
    },
    [push, errorMessage, store, bump],
  );

  const lateError = useMemo(
    () => ({ onError: (e: unknown) => push({ message: errorMessage(e), kind: 'error' }) }),
    [push, errorMessage],
  );

  const openItem = (id: string) => {
    const node = store.nodes.get(id);
    if (!node) return;
    if (view === 'trash' || store.isTrashed(id)) {
      push({ message: t('explorer.inTrash') });
      return;
    }
    if (node.type === 'folder') navigate(`/folders/${id}`);
    else {
      activity.record(id, 'open');
      setPreview(id);
    }
  };

  // La vista previa es de la página en la que se abrió: ir a otra, o volver atrás, la cierra. Sustituir
  // la entrada actual (p. ej. los filtros de la búsqueda) no es irse.
  const navigation = useNavigationType();
  const [previewAt, setPreviewAt] = useState(location);
  if (previewAt.key !== location.key) {
    setPreviewAt(location);
    if (navigation !== 'REPLACE' || previewAt.pathname !== location.pathname) setPreview(null);
  }

  // Abrir un archivo desde una sugerencia del buscador: llega a su carpeta con `state.reveal`.
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealedFile, setRevealedFile] = useState<string | null>(null);
  // O desde la app nativa (y cualquier enlace propio): `#item=<id>` lo abre, `#select=<id>` lo marca.
  const [, linkMode, linkId] = /^#(item|select)=([0-9a-f-]{36})$/.exec(location.hash) ?? [];
  const reveal = (location.state as { reveal?: unknown } | null)?.reveal ?? linkId;
  if (
    ready &&
    typeof reveal === 'string' &&
    revealedKey !== location.key &&
    nodes.some((n) => n.id === reveal)
  ) {
    setRevealedKey(location.key);
    setSelection({ selected: new Set([reveal]), anchor: reveal, focus: reveal });
    if (linkMode !== 'select' && store.nodes.get(reveal)?.type === 'file') {
      setRevealedFile(reveal);
      setPreview(reveal);
    }
  }
  useEffect(() => {
    if (revealedFile) activity.record(revealedFile, 'open');
  }, [revealedFile, revealedKey, activity]);

  const download = (ids: string[], nativeMode?: NativeSaveMode) =>
    run(async () => {
      if (ids.length === 0) return;
      const only = store.nodes.get(ids[0]!);
      if (ids.length === 1 && only?.type === 'file') {
        activity.record(only.id, 'open');
        await downloadFile(store, only.id, { ...lateError, nativeMode });
      } else {
        const zipName =
          ids.length === 1
            ? `${store.peekName(ids[0]!) || t('drive.zipName')}.zip`
            : `${t('drive.zipName')}.zip`;
        await downloadZip(store, ids, zipName, lateError);
      }
    });

  const parentName = (id: string | null) => (id ? label(id) : '');

  const move = (ids: string[], target: string) =>
    run(async () => {
      const movable = ids.filter((id) => {
        const n = store.nodes.get(id);
        return (
          n &&
          n.parentId !== target &&
          n.id !== target &&
          !store.ancestry(target).chain.some((a) => a.id === id)
        );
      });
      if (movable.length === 0) return;
      const movedName = label(movable[0]!);
      const targetName = parentName(target);
      const from = new Map(movable.map((id) => [id, store.nodes.get(id)!.parentId!]));
      await store.batch(async () => {
        for (const id of movable) await store.move(id, target);
      });
      setSelection(EMPTY_SELECTION);
      push({
        message:
          movable.length === 1
            ? t('explorer.toast.movedOne', { name: movedName, target: targetName })
            : t('explorer.toast.movedMany', { count: movable.length, target: targetName }),
        undo: () =>
          void run(async () => {
            await store.batch(async () => {
              for (const [id, parent] of from) await store.move(id, parent);
            });
            push({ message: t('explorer.toast.undone') });
          }),
      });
    });

  const trash = (ids: string[]) =>
    run(async () => {
      if (ids.length === 0) return;
      const names = ids.map(label);
      await store.batch(async () => {
        for (const id of ids) await store.trash(id);
      });
      setSelection(EMPTY_SELECTION);
      push({
        message:
          ids.length === 1
            ? t('explorer.toast.trashedOne', { name: names[0] })
            : t('explorer.toast.trashedMany', { count: ids.length }),
        undo: () =>
          void run(async () => {
            await store.batch(async () => {
              for (const id of ids) await store.restore(id);
            });
            push({ message: t('explorer.toast.undone') });
          }),
      });
    });

  const restore = (ids: string[]) =>
    run(async () => {
      let toRoot = 0;
      await store.batch(async () => {
        for (const id of ids) if ((await store.restore(id)) === 'root') toRoot++;
      });
      setSelection(EMPTY_SELECTION);
      push({
        message:
          toRoot > 0
            ? t('explorer.toast.restoredRoot', { count: ids.length })
            : t('explorer.toast.restored', { count: ids.length }),
      });
    });

  const purge = (ids: string[]) =>
    run(async () => {
      await store.batch(async () => {
        for (const id of ids) await store.purge(id);
      });
      setSelection(EMPTY_SELECTION);
      push({ message: t('explorer.toast.purged', { count: ids.length }) });
    });

  const downloadVersion = (id: string, v: FileVersion) =>
    run(async () => {
      await downloadFile(store, id, { ...lateError, versionId: v.id });
    });

  const restoreVersion = (id: string, v: FileVersion) =>
    run(async () => {
      await store.restoreVersion(id, v.id);
      push({ message: t('explorer.toast.versionRestored') });
    });

  const deleteVersion = (id: string, v: FileVersion) =>
    run(async () => {
      await store.deleteVersion(id, v.id);
      push({ message: t('explorer.toast.versionDeleted') });
    });

  const star = (ids: string[]) =>
    run(async () => {
      const value = !ids.every((id) => store.nodes.get(id)?.starred);
      await store.batch(async () => {
        for (const id of ids) await store.setStar(id, value);
      });
      push({
        message: value
          ? t('explorer.toast.starred', { count: ids.length })
          : t('explorer.toast.unstarred', { count: ids.length }),
      });
    });

  const copy = (ids: string[]) =>
    run(async () => {
      await store.batch(async () => {
        for (const id of ids) {
          const n = store.nodes.get(id);
          if (!n?.parentId) continue;
          const taken = new Set((await store.childNames(n.parentId)).keys());
          const base = t('drive.copyName', { name: (await store.name(id)) ?? '' });
          await store.copy(id, n.parentId, taken.has(base) ? keepBothName(base, taken) : base);
        }
      });
      push({ message: t('explorer.toast.copied', { count: ids.length }) });
    });

  /** Copia lo compartido conmigo a «Mi unidad» (se cobra a mi cuota). */
  const copyToMine = (ids: string[]) =>
    run(async () => {
      const root = store.rootId;
      if (!root) return;
      await store.batch(async () => {
        for (const id of ids) {
          const taken = new Set((await store.childNames(root)).keys());
          const base = (await store.name(id)) ?? id;
          await store.copy(id, root, taken.has(base) ? keepBothName(base, taken) : base);
        }
      });
      push({ message: t('share.toast.copiedToMine', { count: ids.length }) });
    });

  const ask = (p: PlannedFile) =>
    new Promise<{ choice: DuplicateChoice; applyAll: boolean } | null>((resolve) => {
      setQuestion({
        name: p.name,
        // Un archivo recibido sin aceptar no admite versiones nuevas (A1): solo «conservar ambos».
        canReplace: p.existing?.type === 'file' && !store.isPendingReceived(p.existing.id),
        resolve: (answer) => {
          setQuestion(null);
          resolve(answer);
        },
      });
    });

  /** Plan (carpetas y duplicados) → diálogo para cada duplicado → bandeja. */
  const startUpload = (
    picked: PickedFile[],
    target: string | null,
    queued?: (ids: string[]) => void,
  ) =>
    run(async () => {
      const parent = target ?? current;
      if (!parent || picked.length === 0) return;
      const plan = await planUploads(store, parent, picked);
      bump();
      const choices = new Map<PlannedFile, DuplicateChoice>();
      let all: DuplicateChoice | null = null;
      for (const p of plan) {
        if (!p.existing) continue;
        if (all) {
          choices.set(p, all);
          continue;
        }
        const answer = await ask(p);
        if (!answer) return;
        choices.set(p, answer.choice);
        if (answer.applyAll) all = answer.choice;
      }
      const ids = manager.enqueue(await resolvePlan(store, plan, choices));
      queued?.(ids);
    });

  const dropFiles = (target: string | null, dt: DataTransfer) => {
    void filesFromDataTransfer(dt).then(
      (picked) => startUpload(picked, target),
      (e: unknown) => push({ message: errorMessage(e), kind: 'error' }),
    );
  };

  const pickFiles = (folder: boolean, target: string | null) => {
    uploadTarget.current = target;
    (folder ? folderInput : fileInput).current?.click();
  };

  const here = view === 'drive' && current && !folderMissing ? current : store.rootId;
  // En una carpeta compartida de solo lectura no se crea ni se sube nada aquí («Nuevo» de la
  // barra lateral crea entonces en «Mi unidad»).
  const canCreateHere = Boolean(here && store.canWrite(here));
  const newTarget = canCreateHere ? here : store.rootId;

  const newEntries = (): MenuEntry[] => [
    {
      id: 'new-folder',
      label: t('explorer.newFolder'),
      icon: FolderPlus,
      shortcut: '⇧N',
      onSelect: () => newTarget && setDialog({ kind: 'newFolder', parentId: newTarget }),
    },
    {
      id: 'upload-file',
      label: t('explorer.uploadFile'),
      icon: FileUp,
      separatorBefore: true,
      onSelect: () => pickFiles(false, newTarget),
    },
    {
      id: 'upload-folder',
      label: t('explorer.uploadFolder'),
      icon: FolderUp,
      onSelect: () => pickFiles(true, newTarget),
    },
  ];

  const itemEntries = (ids: string[]): MenuEntry[] => {
    const one = ids.length === 1 ? store.nodes.get(ids[0]!) : undefined;
    if (trashLike) {
      // Restaurar o eliminar definitivamente: solo lo propio puesto en la papelera él mismo.
      if (!trashActionable(ids)) return [];
      return [
        {
          id: 'restore',
          label: t('drive.restore'),
          icon: RotateCcw,
          onSelect: () => void restore(ids),
        },
        {
          id: 'purge',
          label: t('drive.purge'),
          icon: Trash,
          danger: true,
          onSelect: () => setDialog({ kind: 'purge', ids }),
        },
        {
          id: 'details',
          label: t('explorer.actions.details'),
          icon: Info,
          separatorBefore: true,
          onSelect: () => openDetails(ids),
        },
      ];
    }
    const allStarred = ids.every((id) => store.nodes.get(id)?.starred);
    const foreign = ids.some((id) => store.isForeign(id));
    // Recibido por una solicitud y sin aceptar: nada se escribe con su NK hasta aceptarlo (A1).
    const pending = ids.some((id) => !store.isForeign(id) && store.isPendingReceived(id));
    const writable = ids.every((id) => store.canWrite(id));
    const structural = ids.every((id) => store.canStructure(id));
    const parentsWritable = ids.every((id) => {
      const p = store.nodes.get(id)?.parentId;
      return p ? store.canWrite(p) : false;
    });
    const received = one ? store.receivedFor(one.id) : undefined;
    const entries: MenuEntry[] = [];
    if (one && pending)
      entries.push({
        id: 'accept',
        label: t('requests.acceptFirst'),
        icon: CheckCheck,
        onSelect: () =>
          void run(async () => {
            await store.acceptReceived(one.id);
            push({ message: t('requests.toast.accepted') });
          }),
      });
    if (one)
      entries.push({
        id: 'open',
        label: one.type === 'folder' ? t('explorer.actions.open') : t('explorer.actions.preview'),
        icon: Eye,
        shortcut: 'Enter',
        onSelect: () => openItem(one.id),
      });
    entries.push(
      {
        id: 'download',
        label: t('drive.download'),
        icon: Download,
        onSelect: () => void download(ids),
      },
      // Dentro de la app nativa (change 21): abrir con otra app o enviar una copia.
      ...(native && one?.type === 'file'
        ? [
            {
              id: 'open-with',
              label: t('native.openWith'),
              icon: ExternalLink,
              onSelect: () => void download(ids, 'open'),
            },
            {
              id: 'send-copy',
              label: t('native.sendCopy'),
              icon: Send,
              onSelect: () => void download(ids, 'share'),
            },
          ]
        : []),
      ...(foreign
        ? []
        : [
            {
              id: 'share',
              label: t('share.action'),
              icon: Share2,
              disabled: !one || pending,
              onSelect: () => one && setDialog({ kind: 'share', id: one.id }),
            },
          ]),
      ...(structural
        ? [
            {
              id: 'move',
              label: t('explorer.actions.moveTo'),
              icon: FolderInput,
              separatorBefore: true,
              disabled: pending,
              onSelect: () => setDialog({ kind: 'move', ids }),
            },
          ]
        : []),
      ...(parentsWritable
        ? [{ id: 'copy', label: t('drive.copy'), icon: Copy, onSelect: () => void copy(ids) }]
        : []),
      ...(foreign
        ? [
            {
              id: 'copy-mine',
              label: t('share.copyToMine'),
              icon: Copy,
              onSelect: () => void copyToMine(ids),
            },
          ]
        : []),
      ...(writable
        ? [
            {
              id: 'rename',
              label: t('drive.rename'),
              icon: Pencil,
              shortcut: 'F2',
              disabled: !one || pending,
              onSelect: () => one && setDialog({ kind: 'rename', id: one.id }),
            },
          ]
        : []),
      {
        id: 'star',
        label: allStarred ? t('drive.unstar') : t('drive.star'),
        icon: allStarred ? StarOff : Star,
        onSelect: () => void star(ids),
      },
      {
        id: 'details',
        label: t('explorer.actions.details'),
        icon: Info,
        onSelect: () => openDetails(ids),
      },
    );
    if (structural)
      entries.push({
        id: 'trash',
        label: t('drive.toTrash'),
        icon: Trash,
        danger: true,
        separatorBefore: true,
        shortcut: t('explorer.shortcuts.deleteKey'),
        onSelect: () => void trash(ids),
      });
    if (received && !received.nested)
      entries.push({
        id: 'leave',
        label: t('share.leave'),
        icon: LogOut,
        danger: true,
        separatorBefore: !structural,
        onSelect: () => setDialog({ kind: 'leave', shareId: received.id, id: received.node.id }),
      });
    return entries;
  };

  const openContextMenu = (id: string | null, anchor: MenuAnchor) => {
    if (id) {
      const ids = selectionRef.current.selected.has(id) ? [...selectionRef.current.selected] : [id];
      setMenu({ anchor, entries: itemEntries(ids), label: t('explorer.contextMenu') });
    } else if (view === 'drive' && !folderMissing && canCreateHere) {
      setSelection((s) => ({ ...s, selected: new Set() }));
      setMenu({ anchor, entries: newEntries(), label: t('explorer.new') });
    } else if (view === 'trash' && nodes.length > 0) {
      setMenu({
        anchor,
        label: t('explorer.contextMenu'),
        entries: [
          {
            id: 'empty-trash',
            label: t('explorer.emptyTrash'),
            icon: Trash,
            danger: true,
            onSelect: () => setDialog({ kind: 'emptyTrash' }),
          },
        ],
      });
    }
  };

  const setDetails = (open: boolean) => {
    // El botón de la barra y cerrar el panel vuelven a la selección (o a la carpeta actual).
    setDetailsPin(null);
    setShowDetails(open);
    writePref('fd.drive.details', open);
  };

  /** Detalles de los elementos del menú (el tocado con «⋮» o la pulsación larga, o la selección). */
  const openDetails = (ids: string[]) => {
    setDetails(true);
    setDetailsPin({ ids, selected: selectionRef.current.selected });
  };

  const changeLayout = (next: Layout) => {
    setLayout(next);
    writePref('fd.drive.layout', next);
  };

  const changeSort = (key: SortKey) => {
    const next = nextSort(sort, key);
    setSort(next);
    writePref('fd.drive.sort', next);
  };

  const canDropOn = useCallback(
    (target: string) => {
      if (!store.canWrite(target)) return false;
      const ids = [...selectionRef.current.selected];
      if (ids.length === 0) return true;
      const chain = store.ancestry(target).chain.map((n) => n.id);
      // Mover solo dentro del mismo árbol (lo propio entre lo propio; lo compartido en su grant).
      const root = store.isForeign(target) ? store.sharedRootOf(target) : null;
      return !ids.some(
        (id) =>
          chain.includes(id) ||
          !store.canStructure(id) ||
          store.isForeign(id) !== store.isForeign(target) ||
          (root !== null && store.sharedRootOf(id) !== root),
      );
    },
    [store],
  );

  // --- Teclado ----------------------------------------------------------------------------
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined);
  const onKey = (e: KeyboardEvent) => {
    if (dialog || preview || menu || question || e.defaultPrevented) return;
    const active = document.activeElement;
    const listEl = document.querySelector('[data-testid="drive-list"]');
    const listFocused =
      !active || active === document.body || (listEl !== null && listEl.contains(active));
    const sc = shortcutFor(e, { inField: isTextField(active), listFocused });
    if (!sc) return;
    const sel = selectionRef.current;
    const ids = selectedIds;
    switch (sc.action) {
      case 'nav': {
        const target = neighbour(list.current?.rows() ?? [], sel.focus, sc.key);
        if (!target) return;
        e.preventDefault();
        setSelection(keyboardMove(sel, order, target, { range: sc.range, toggle: sc.toggle }));
        list.current?.focus();
        return;
      }
      case 'open':
        if (sel.focus) {
          e.preventDefault();
          openItem(sel.focus);
        }
        return;
      case 'toggle':
        e.preventDefault();
        setSelection(toggleFocused(sel));
        return;
      case 'selectAll':
        e.preventDefault();
        setSelection(selectAll(order, sel));
        list.current?.focus();
        return;
      case 'clear':
        if (sel.selected.size > 0) {
          e.preventDefault();
          setSelection({ ...sel, selected: new Set() });
        }
        return;
      case 'rename':
        if (ids.length === 1 && !trashLike && store.canWrite(ids[0]!)) {
          e.preventDefault();
          setDialog({ kind: 'rename', id: ids[0]! });
        }
        return;
      case 'trash':
        if (ids.length === 0) return;
        e.preventDefault();
        if (trashLike) {
          if (trashActionable(ids)) setDialog({ kind: 'purge', ids });
        } else if (ids.every((id) => store.canStructure(id))) void trash(ids);
        return;
      case 'menu': {
        const id = sel.focus ?? ids[0];
        if (!id) return;
        e.preventDefault();
        const el = document.getElementById(`fd-item-${id}`);
        const r = el?.getBoundingClientRect();
        openContextMenu(id, r ? { x: r.left + 24, y: r.bottom } : { x: 80, y: 120 });
        return;
      }
      case 'search': {
        const input = document.getElementById(SEARCH_INPUT_ID);
        if (input) {
          e.preventDefault();
          input.focus();
        }
        return;
      }
      case 'help':
        e.preventDefault();
        setDialog({ kind: 'help' });
        return;
      case 'parent':
        if (view === 'drive' && crumbs.length > 1) {
          e.preventDefault();
          const parent = crumbs[crumbs.length - 2]!;
          navigate(parent.id === store.rootId ? '/' : `/folders/${parent.id}`);
        }
        return;
      case 'newFolder':
        if (newTarget) {
          e.preventDefault();
          setDialog({ kind: 'newFolder', parentId: newTarget });
        }
        return;
    }
  };
  useLayoutEffect(() => {
    keyHandler.current = onKey;
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  // --- Arrastrar archivos del sistema ------------------------------------------------------
  const isFileDrag = (e: DragEvent) =>
    [...e.dataTransfer.types].includes('Files') &&
    ![...e.dataTransfer.types].includes('application/x-fers-drive-nodes');
  const mainDrop = {
    onDragEnter: (e: DragEvent) => {
      if (view !== 'drive' || folderMissing || !canCreateHere || !isFileDrag(e)) return;
      dragDepth.current++;
      setFileDrag(true);
    },
    onDragOver: (e: DragEvent) => {
      if (view !== 'drive' || folderMissing || !canCreateHere || !isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setFileDrag(false);
    },
    onDrop: (e: DragEvent) => {
      dragDepth.current = 0;
      setFileDrag(false);
      if (view !== 'drive' || folderMissing || !canCreateHere || !isFileDrag(e)) return;
      e.preventDefault();
      dropFiles(current, e.dataTransfer);
    },
  };

  const crumbDropProps = (id: string) => ({
    onDragOver: (e: DragEvent) => {
      if (![...e.dataTransfer.types].includes('application/x-fers-drive-nodes') || id === current)
        return;
      if (!canDropOn(id)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setCrumbDrop(id);
    },
    onDragLeave: () => setCrumbDrop(null),
    onDrop: (e: DragEvent) => {
      setCrumbDrop(null);
      const raw = e.dataTransfer.getData('application/x-fers-drive-nodes');
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();
      const ids = (JSON.parse(raw) as unknown[]).filter((x): x is string => typeof x === 'string');
      void move(ids, id);
    },
  });

  // --- Render --------------------------------------------------------------------------------
  const usedBytes = usage?.usedBytes ?? localUsage;
  const viewTitle = t(`explorer.viewNames.${view}`);
  const rootId = store.rootId;
  const rootDecrypted = rootId ? store.peekName(rootId) : undefined;

  const emptyKind: EmptyKind = view === 'drive' ? 'folder' : view;
  const empty = (
    <div className="fd-empty" data-testid="empty-state">
      <EmptyIllustration kind={emptyKind} />
      <h2 className="fd-empty__title">{t(`explorer.empty.${emptyKind}.title`)}</h2>
      <p className="fd-empty__text">{t(`explorer.empty.${emptyKind}.text`)}</p>
      {emptyKind === 'folder' && canCreateHere && (
        <button
          type="button"
          className="fd-button fd-button--tonal"
          onClick={() => pickFiles(false, current)}
        >
          <FileUp size={18} aria-hidden="true" />
          {t('explorer.uploadFile')}
        </button>
      )}
    </div>
  );

  const selectedForeign = selectedIds.some((id) => store.isForeign(id));
  const selectedWritable = selectedIds.every((id) => store.canWrite(id));
  const selectedStructural = selectedIds.every((id) => store.canStructure(id));
  const actionBar = selectedIds.length > 0 && (
    <div
      className="fd-actionbar"
      role="toolbar"
      aria-label={t('explorer.selectionActions')}
      data-testid="action-bar"
    >
      <button
        type="button"
        className="fd-icon-button"
        aria-label={t('explorer.clearSelection')}
        title={t('explorer.clearSelection')}
        onClick={() => setSelection(EMPTY_SELECTION)}
      >
        <X size={20} aria-hidden="true" />
      </button>
      <span className="fd-actionbar__count" aria-live="polite" data-testid="selection-count">
        {t('explorer.selected', { count: selectedIds.length })}
      </span>
      <span className="fd-actionbar__actions">
        {trashLike ? (
          trashActionable(selectedIds) && (
            <>
              <ActionButton
                icon={RotateCcw}
                label={t('drive.restore')}
                onClick={() => void restore(selectedIds)}
              />
              <ActionButton
                icon={Trash}
                label={t('drive.purge')}
                onClick={() => setDialog({ kind: 'purge', ids: selectedIds })}
              />
            </>
          )
        ) : (
          <>
            <ActionButton
              icon={Download}
              label={t('drive.download')}
              onClick={() => void download(selectedIds)}
            />
            {!selectedForeign && (
              <ActionButton
                icon={Share2}
                label={t('share.action')}
                disabled={selectedIds.length !== 1}
                onClick={() => setDialog({ kind: 'share', id: selectedIds[0]! })}
              />
            )}
            {selectedStructural && (
              <ActionButton
                icon={FolderInput}
                label={t('explorer.actions.moveTo')}
                onClick={() => setDialog({ kind: 'move', ids: selectedIds })}
              />
            )}
            <ActionButton
              icon={Copy}
              label={selectedForeign ? t('share.copyToMine') : t('drive.copy')}
              onClick={() => void (selectedForeign ? copyToMine : copy)(selectedIds)}
            />
            {selectedWritable && (
              <ActionButton
                icon={Pencil}
                label={t('drive.rename')}
                disabled={selectedIds.length !== 1}
                onClick={() => setDialog({ kind: 'rename', id: selectedIds[0]! })}
              />
            )}
            <ActionButton
              icon={selectedIds.every((id) => store.nodes.get(id)?.starred) ? StarOff : Star}
              label={
                selectedIds.every((id) => store.nodes.get(id)?.starred)
                  ? t('drive.unstar')
                  : t('drive.star')
              }
              onClick={() => void star(selectedIds)}
            />
            {selectedStructural && (
              <ActionButton
                icon={Trash}
                label={t('drive.toTrash')}
                onClick={() => void trash(selectedIds)}
              />
            )}
            {/* Todas las acciones del menú contextual (en táctil, sin clic derecho). */}
            <ActionButton
              icon={EllipsisVertical}
              label={t('explorer.moreSelected')}
              onClick={(e) =>
                setMenu({
                  anchor: { rect: e.currentTarget.getBoundingClientRect(), align: 'end' },
                  entries: itemEntries(selectedIds),
                  label: t('explorer.contextMenu'),
                })
              }
            />
          </>
        )}
        <ActionButton
          icon={Info}
          label={t('explorer.actions.details')}
          pressed={showDetails}
          onClick={() => setDetails(!showDetails)}
        />
      </span>
    </div>
  );

  let heading;
  if (view === 'drive' && !folderMissing) {
    heading = (
      <nav aria-label={t('drive.breadcrumbs')} className="fd-crumbs">
        <ol>
          {crumbs.length > 0 && store.isForeign(crumbs[0]!.id) && (
            <li className="fd-crumbs__item">
              <Link to="/shared" className="fd-crumbs__link" data-testid="crumb-shared">
                {t('explorer.viewNames.shared')}
              </Link>
            </li>
          )}
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            const isRoot = c.id === rootId;
            const text = label(c.id);
            return (
              <li key={c.id} className="fd-crumbs__item">
                {(i > 0 || store.isForeign(c.id)) && (
                  <ChevronRight size={18} aria-hidden="true" className="fd-crumbs__sep" />
                )}
                {last ? (
                  <button
                    type="button"
                    className="fd-crumbs__current"
                    aria-current="page"
                    aria-haspopup="menu"
                    data-testid="current-folder"
                    onClick={(e) =>
                      canCreateHere &&
                      setMenu({
                        anchor: { rect: e.currentTarget.getBoundingClientRect() },
                        entries: newEntries(),
                        label: t('explorer.new'),
                      })
                    }
                  >
                    <span
                      {...(isRoot
                        ? { 'data-testid': 'root-name', 'data-decrypted': rootDecrypted != null }
                        : {})}
                    >
                      {text}
                    </span>
                  </button>
                ) : (
                  <Link
                    to={isRoot ? '/' : `/folders/${c.id}`}
                    className={`fd-crumbs__link${crumbDrop === c.id ? ' fd-crumbs__link--drop' : ''}`}
                    {...(isRoot
                      ? { 'data-testid': 'root-name', 'data-decrypted': rootDecrypted != null }
                      : {})}
                    {...crumbDropProps(c.id)}
                  >
                    {text}
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
    );
  } else {
    heading = (
      <span className="fd-view-title">
        {folderMissing ? t('explorer.notFound.title') : viewTitle}
      </span>
    );
  }

  const dialogEl = (() => {
    if (!dialog) return null;
    const close = () => setDialog(null);
    switch (dialog.kind) {
      case 'newFolder':
        return (
          <NameDialog
            testId="new-folder-dialog"
            title={t('explorer.newFolder')}
            label={t('drive.folderName')}
            initial={t('explorer.untitledFolder')}
            selectLength={t('explorer.untitledFolder').length}
            submitLabel={t('explorer.create')}
            onClose={close}
            onSubmit={(name) =>
              run(async () => {
                await store.createFolder(dialog.parentId, name);
                close();
              })
            }
          />
        );
      case 'rename': {
        const node = store.nodes.get(dialog.id);
        const name = store.peekName(dialog.id) ?? '';
        return (
          <NameDialog
            testId="rename-dialog"
            title={t('drive.rename')}
            label={t('drive.newName')}
            initial={name}
            selectLength={baseNameLength(name, node?.type === 'folder')}
            submitLabel={t('drive.save')}
            onClose={close}
            onSubmit={(next) =>
              run(async () => {
                if (next !== name) await store.rename(dialog.id, next);
                close();
              })
            }
          />
        );
      }
      case 'move': {
        const first = store.nodes.get(dialog.ids[0]!);
        return (
          <MoveDialog
            store={store}
            ids={dialog.ids}
            startId={first?.parentId ?? rootId!}
            names={label}
            onClose={close}
            onMove={(target) => void move(dialog.ids, target)}
          />
        );
      }
      case 'purge':
        return (
          <ConfirmDialog
            testId="purge-dialog"
            title={t('explorer.purgeDialog.title', { count: dialog.ids.length })}
            body={
              dialog.ids.length === 1
                ? t('explorer.purgeDialog.bodyOne', { name: label(dialog.ids[0]!) })
                : t('explorer.purgeDialog.bodyMany', { count: dialog.ids.length })
            }
            confirmLabel={t('drive.purge')}
            onClose={close}
            onConfirm={() => void purge(dialog.ids)}
          />
        );
      case 'emptyTrash':
        return (
          <ConfirmDialog
            testId="empty-trash-dialog"
            title={t('explorer.emptyTrashDialog.title')}
            body={t('explorer.emptyTrashDialog.body', { count: store.trashed().length })}
            confirmLabel={t('explorer.emptyTrash')}
            onClose={close}
            onConfirm={() => void purge(store.trashed().map((n) => n.id))}
          />
        );
      case 'restoreVersion':
        return (
          <ConfirmDialog
            testId="restore-version-dialog"
            title={t('explorer.versions.restoreTitle')}
            body={t('explorer.versions.restoreBody', {
              date: formatDateLong(dialog.version.createdAt, lang),
            })}
            confirmLabel={t('explorer.versions.restore')}
            danger={false}
            onClose={close}
            onConfirm={() => void restoreVersion(dialog.id, dialog.version)}
          />
        );
      case 'deleteVersion':
        return (
          <ConfirmDialog
            testId="delete-version-dialog"
            title={t('explorer.versions.deleteTitle')}
            body={t('explorer.versions.deleteBody', {
              date: formatDateLong(dialog.version.createdAt, lang),
            })}
            confirmLabel={t('explorer.versions.delete')}
            onClose={close}
            onConfirm={() => void deleteVersion(dialog.id, dialog.version)}
          />
        );
      case 'share':
        return (
          <ShareDialog
            store={store}
            nodeId={dialog.id}
            name={label(dialog.id)}
            onClose={() => {
              close();
              void store.sync().then(bump, () => undefined);
            }}
            onDone={(message) => push({ message })}
          />
        );
      case 'leave':
        return (
          <ConfirmDialog
            testId="leave-dialog"
            title={t('share.leaveTitle')}
            body={t('share.leaveBody', { name: label(dialog.id) })}
            confirmLabel={t('share.leave')}
            onClose={close}
            onConfirm={() =>
              void run(async () => {
                await store.leaveShare(dialog.shareId);
                push({ message: t('share.toast.left') });
              })
            }
          />
        );
      case 'help':
        return <ShortcutsDialog onClose={close} />;
    }
  })();

  const previewSiblings = order.filter((id) => store.nodes.get(id)?.type === 'file');

  return (
    <div className={`fd-explorer${showDetails ? ' fd-explorer--details' : ''}`} data-testid="drive">
      <h1 className="fd-visually-hidden">
        {folderMissing
          ? t('explorer.notFound.title')
          : view === 'drive' && crumbs.length > 0
            ? label(crumbs[crumbs.length - 1]!.id)
            : viewTitle}
      </h1>
      {drawer && (
        <div className="fd-drawer-backdrop" onClick={() => setDrawer(false)} aria-hidden="true" />
      )}
      <Sidebar
        view={view}
        open={drawer}
        onNew={(rect) =>
          setMenu({ anchor: { rect }, entries: newEntries(), label: t('explorer.new') })
        }
        onDropToRoot={(ids) =>
          rootId && !ids.some((id) => store.isForeign(id)) && void move(ids, rootId)
        }
        onDropToTrash={(ids) => ids.every((id) => store.canStructure(id)) && void trash(ids)}
        usedBytes={usedBytes}
        quotaBytes={usage?.quotaBytes ?? null}
        freeable={usage?.breakdown}
        onNavigate={() => setDrawer(false)}
      />
      <section className="fd-pane" aria-label={viewTitle} {...mainDrop}>
        <div className="fd-pane__head">
          <button
            type="button"
            className="fd-icon-button fd-pane__menu"
            aria-label={t('explorer.openMenu')}
            aria-expanded={drawer}
            onClick={() => setDrawer(true)}
          >
            <MenuIcon size={22} aria-hidden="true" />
          </button>
          <div className="fd-pane__title">{heading}</div>
          <div className="fd-pane__tools">
            <div className="fd-segmented" role="group" aria-label={t('explorer.layout.label')}>
              <button
                type="button"
                className="fd-segmented__btn"
                aria-pressed={layout === 'list'}
                aria-label={t('explorer.layout.list')}
                title={t('explorer.layout.list')}
                onClick={() => changeLayout('list')}
              >
                <List size={18} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="fd-segmented__btn"
                aria-pressed={layout === 'grid'}
                aria-label={t('explorer.layout.grid')}
                title={t('explorer.layout.grid')}
                onClick={() => changeLayout('grid')}
              >
                <LayoutGrid size={18} aria-hidden="true" />
              </button>
            </div>
            <button
              type="button"
              className="fd-icon-button"
              aria-pressed={showDetails}
              aria-label={t('explorer.actions.details')}
              title={t('explorer.actions.details')}
              onClick={() => setDetails(!showDetails)}
              data-testid="details-toggle"
            >
              <Info size={20} aria-hidden="true" />
            </button>
          </div>
        </div>
        {missingRotations.length > 0 && (
          <div className="fd-shared-banner" data-testid="missing-rotations">
            {missingRotations.map((id) => (
              <div key={id} className="fd-alert" role="alert" data-testid="missing-rotation">
                <p>{t('share.rotationMissing', { id: id.slice(0, 8) })}</p>
                <button
                  type="button"
                  className="fd-button fd-button--text"
                  onClick={() =>
                    void run(async () => {
                      await store.discardIntent(id);
                      setMissingRotations(await store.missingRotations());
                    })
                  }
                  data-testid="discard-rotation"
                >
                  {t('share.discardRotation')}
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="fd-pane__bar">
          {actionBar || (
            <div className="fd-filterbar">
              {view === 'trash' ? (
                <>
                  <p className="fd-hint" data-testid="trash-note">
                    {t('explorer.trashNote', { days: usage?.trashRetentionDays ?? 30 })}
                  </p>
                  {nodes.length > 0 && (
                    <button
                      type="button"
                      className="fd-button fd-button--text"
                      onClick={() => setDialog({ kind: 'emptyTrash' })}
                    >
                      {t('explorer.emptyTrash')}
                    </button>
                  )}
                </>
              ) : view === 'shared' &&
                (store.keyringError ||
                  store.blockedShares().length > 0 ||
                  store.pendingShares().length > 0) ? (
                <div className="fd-shared-banner" data-testid="blocked-shares">
                  {store.keyringError ? (
                    <div className="fd-alert" role="alert" data-testid="keyring-error">
                      <p>{t(`errors.${store.keyringError}`)}</p>
                    </div>
                  ) : null}
                  {store.pendingShares().map((s) => (
                    <div key={s.id} className="fd-alert" role="status" data-testid="pending-share">
                      <p>
                        {t('share.ownerNew', {
                          name: s.owner.username,
                          fingerprint: s.trust.fingerprint,
                        })}
                      </p>
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => void run(() => store.acceptOwner(s))}
                        data-testid="accept-share"
                      >
                        {t('share.acceptShare')}
                      </button>
                    </div>
                  ))}
                  {store.keyringError
                    ? null
                    : store.blockedShares().map((s) => (
                        <div key={s.id} className="fd-alert" role="alert">
                          <p>
                            {t('share.ownerKeyChanged', {
                              name: s.owner.username,
                              fingerprint: s.trust.fingerprint || '—',
                            })}
                          </p>
                          {s.trust.fingerprint && (
                            <button
                              type="button"
                              className="fd-button fd-button--text"
                              onClick={() => void run(() => store.acceptOwner(s))}
                            >
                              {t('share.acceptNewKey')}
                            </button>
                          )}
                        </div>
                      ))}
                </div>
              ) : view === 'recent' || layout === 'list' ? null : (
                <label className="fd-sort">
                  <span>{t('explorer.sort.label')}</span>
                  <select
                    className="fd-select"
                    value={`${sort.key}:${sort.dir}`}
                    onChange={(e) => {
                      const [key, dir] = e.target.value.split(':') as [SortKey, SortSpec['dir']];
                      setSort({ key, dir });
                      writePref('fd.drive.sort', { key, dir });
                    }}
                  >
                    {(['name', 'modified', 'size'] as const).flatMap((k) =>
                      (['asc', 'desc'] as const).map((d) => (
                        <option key={`${k}:${d}`} value={`${k}:${d}`}>
                          {t(`explorer.columns.${k}`)} · {t(`explorer.sort.${d}`)}
                        </option>
                      )),
                    )}
                  </select>
                </label>
              )}
              {view === 'search' && searchState && (
                <>
                  <SearchChips
                    filters={searchState.filters}
                    onChange={(f) => {
                      const [to, opts] = searchTarget(searchState.q, f);
                      navigate(to, { ...opts, replace: true });
                    }}
                  />
                  <p className="fd-hint" role="status" data-testid="search-count">
                    {results.total > results.ids.length
                      ? t('search.resultsLimited', {
                          count: results.total,
                          shown: results.ids.length,
                        })
                      : t('search.results', { count: results.total })}
                    {indexer.progress().pending > 0 &&
                      ` · ${t('search.indexing', { count: indexer.progress().pending })}`}
                  </p>
                </>
              )}
            </div>
          )}
        </div>
        <div className="fd-pane__body">
          {loadError ? (
            <div className="fd-empty" role="alert">
              <p className="fd-alert">{loadError}</p>
              <button
                type="button"
                className="fd-button"
                onClick={() => {
                  setLoadError(null);
                  load();
                }}
              >
                {t('explorer.retry')}
              </button>
            </div>
          ) : !ready ? (
            <div
              className="fd-skeleton"
              aria-busy="true"
              aria-label={t('app.loading')}
              data-testid="skeleton"
            >
              {Array.from({ length: 8 }, (_, i) => (
                <div key={i} className="fd-skeleton__row">
                  <span className="fd-skeleton__icon" />
                  <span className="fd-skeleton__bar" />
                </div>
              ))}
            </div>
          ) : folderMissing ? (
            <div className="fd-empty" data-testid="not-found">
              <EmptyIllustration kind="search" />
              <h2 className="fd-empty__title">{t('explorer.notFound.title')}</h2>
              <p className="fd-empty__text">{t('explorer.notFound.text')}</p>
              <Link className="fd-button" to="/">
                {t('explorer.notFound.back')}
              </Link>
            </div>
          ) : (
            <ItemsView
              ref={list}
              layout={layout}
              sections={sections}
              selection={selection}
              onSelection={setSelection}
              onOpen={openItem}
              onContextMenu={openContextMenu}
              sort={
                view === 'recent'
                  ? { key: 'modified', dir: 'desc' }
                  : view === 'search'
                    ? (searchSort ?? RELEVANCE_SORT)
                    : sort
              }
              onSort={
                view === 'recent'
                  ? () => undefined
                  : view === 'search'
                    ? (key) =>
                        setSearchSort((s) =>
                          s ? nextSort(s, key) : { key, dir: key === 'name' ? 'asc' : 'desc' },
                        )
                    : changeSort
              }
              dateLabel={
                view === 'trash' ? t('explorer.columns.trashed') : t('explorer.columns.modified')
              }
              label={viewTitle}
              draggable={!trashLike && view !== 'shared'}
              canDropOn={canDropOn}
              onDropNodes={(target, ids) => void move(ids, target)}
              onDropFiles={(target, dt) => dropFiles(target, dt)}
              // En los resultados no se piden metadatos ni miniaturas al hacerse visibles: cada
              // petición diría al servidor qué ids coinciden con la consulta. Tamaño estimado e
              // icono por tipo; el exacto y la vista previa, al seleccionar o abrir.
              onVisible={view === 'search' ? NO_META : requestMeta}
              renderThumb={
                view === 'search'
                  ? undefined
                  : (row) => <Thumb thumbs={thumbs} id={row.id} kind={row.kind} />
              }
              empty={empty}
              touchSelecting={selection.selected.size > 0}
            />
          )}
          {fileDrag && (
            <div className="fd-dropzone" data-testid="drop-overlay" aria-hidden="true">
              <div className="fd-dropzone__card">
                <FileUp size={28} aria-hidden="true" />
                {t('explorer.dropHere', {
                  name: crumbs.length ? label(crumbs[crumbs.length - 1]!.id) : viewTitle,
                })}
              </div>
            </div>
          )}
        </div>
      </section>
      {showDetails && (
        <DetailsPanel
          store={store}
          ids={detailsTarget(detailsPin, selection.selected, selectedIds, (id) =>
            store.nodes.has(id),
          )}
          fallbackId={view === 'drive' && !folderMissing ? current : null}
          label={label}
          onClose={() => setDetails(false)}
          tick={version + nameTick + metaTick}
          meId={userId}
          onDownloadVersion={(id, v) => void downloadVersion(id, v)}
          onRestoreVersion={(id, v) => setDialog({ kind: 'restoreVersion', id, version: v })}
          onDeleteVersion={(id, v) => setDialog({ kind: 'deleteVersion', id, version: v })}
          retention={
            usage ? { count: usage.versionKeepCount, days: usage.versionKeepDays } : undefined
          }
        />
      )}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        data-testid="upload-input"
        onChange={(e) => {
          const picked = filesFromInput(e.target.files ?? []);
          e.target.value = '';
          void startUpload(picked, uploadTarget.current);
          uploadTarget.current = null;
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        data-testid="upload-folder-input"
        {...{ webkitdirectory: '', directory: '' }}
        onChange={(e) => {
          const picked = filesFromInput(e.target.files ?? []);
          e.target.value = '';
          void startUpload(picked, uploadTarget.current);
          uploadTarget.current = null;
        }}
      />
      {menu && (
        <Menu
          entries={menu.entries}
          anchor={menu.anchor}
          label={menu.label}
          onClose={() => setMenu(null)}
          testId="context-menu"
        />
      )}
      {dialogEl}
      {question && <DuplicateDialog question={question} />}
      {preview && (
        <Preview
          store={store}
          thumbs={thumbs}
          id={preview}
          siblings={previewSiblings}
          onNavigate={setPreview}
          onClose={() => setPreview(null)}
          onDownload={(id) => void download([id])}
          onOpenWith={native ? (id) => void download([id], 'open') : undefined}
          onRegenerate={
            store.isForeign(preview) || store.isPendingReceived(preview)
              ? undefined
              : (id) =>
                  void thumbs.regenerate(id).then((ok) =>
                    push({
                      message: t(ok ? 'preview.regenerated' : 'preview.regenerateFailed'),
                    }),
                  )
          }
        />
      )}
      {/* Móvil (change 21): «Nuevo» flotante, como en Drive; en escritorio lo oculta el CSS. */}
      {view !== 'trash' && selectedIds.length === 0 && (
        <button
          type="button"
          className="fd-fab"
          aria-haspopup="menu"
          aria-label={t('explorer.new')}
          title={t('explorer.new')}
          onClick={(e) =>
            setMenu({
              anchor: { rect: e.currentTarget.getBoundingClientRect(), align: 'end' },
              entries: newEntries(),
              label: t('explorer.new'),
            })
          }
          data-testid="fab-new"
        >
          <Plus size={24} aria-hidden="true" />
        </button>
      )}
      <IncomingShares
        store={store}
        manager={manager}
        ready={ready}
        defaultFolder={canCreateHere ? here : store.rootId}
        names={label}
        startUpload={startUpload}
        onQueued={(count) => push({ message: t('native.incoming.queued', { count }) })}
      />
      <ToastHost toasts={toasts} dismiss={dismiss} />
      <UploadTray manager={manager} />
    </div>
  );
}

function ActionButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  pressed,
}: {
  icon: typeof Info;
  label: string;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      className="fd-icon-button"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <Icon size={20} aria-hidden="true" />
    </button>
  );
}
