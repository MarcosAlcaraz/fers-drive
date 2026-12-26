/**
 * Árbol y gestor de subidas de la sesión: sobreviven a cambiar de ruta (Ajustes, Admin) para que
 * una subida en curso no se pierda. Se descartan al cerrar sesión o cambiar de usuario (las claves
 * del worker se borran entonces). Desde el change 12 también el índice de búsqueda y la actividad
 * reciente, guardados en local cifrados con K_local.
 */
import { getCrypto } from '../crypto/instance';
import { watchUploadActivity } from '../native/uploads';
import { ThumbnailService } from '../previews/thumbs';
import { openMedia } from '../transfer/sw-bridge';
import { UploadManager } from '../transfer/uploader';
import { RecentActivity } from './activity';
import { SearchIndexer } from './indexer';
import { localVault } from './localVault';
import { DriveStore } from './store';

export interface DriveSession {
  userId: string;
  store: DriveStore;
  manager: UploadManager;
  /** Miniaturas y vistas previas cifradas (change 13). */
  thumbs: ThumbnailService;
  indexer: SearchIndexer;
  activity: RecentActivity;
}

let current: (DriveSession & { dispose: () => void }) | null = null;

/** Miniaturas de «Mi unidad» y lo compartido conmigo (generación solo donde se puede escribir). */
export function driveThumbnails(store: DriveStore, selfId?: string): ThumbnailService {
  return new ThumbnailService(store, {
    selfId,
    versionOf: (id) => store.nodes.get(id)?.currentVersionId ?? null,
    pathOf: (id) => store.keyPath(id),
    canGenerate: (id) => store.canWrite(id) && !store.isPendingReceived(id),
    mediaUrl: async (id) => {
      const media = await openMedia(store, id).catch(() => null);
      if (!media) return null;
      // Solo por el Service Worker (por rangos); sin él habría que bajar el vídeo entero.
      if (media.via !== 'sw') {
        media.close();
        return null;
      }
      return media;
    },
  });
}

export function driveSession(userId: string): DriveSession {
  if (!current || current.userId !== userId) {
    endDriveSession();
    const store = new DriveStore();
    const manager = new UploadManager(store);
    const thumbs = driveThumbnails(store, userId);
    manager.afterComplete = async ({ file, node, name, versionId, blobId, cvk }) => {
      // B9: lo recibido sin aceptar no lleva derivados (su CVK la eligió el remitente): ni se
      // intenta; solo se libera la CVK.
      if (store.isPendingReceived(node.id)) {
        await getCrypto()
          .call('releaseKey', { handle: cvk })
          .catch(() => undefined);
        return;
      }
      return thumbs.afterUpload({ file, name, versionId, blobId, cvk });
    };
    const vault = localVault(userId);
    const indexer = new SearchIndexer(store, vault);
    const activity = new RecentActivity(vault);
    indexer.start();
    void activity.load();
    const offComplete = manager.onComplete((node) => activity.record(node.id, 'upload'));
    // Dentro de la app nativa: notificación de progreso de subidas (no-op en un navegador).
    const offActivity = watchUploadActivity(manager);
    // Al ocultar la pestaña se guarda ya (la MK sigue en el worker mientras haya sesión).
    const onHide = () => {
      if (document.visibilityState === 'hidden') {
        void indexer.flush();
        void activity.flush();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onHide);
    current = {
      userId,
      store,
      manager,
      thumbs,
      indexer,
      activity,
      dispose: () => {
        offComplete();
        offActivity();
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onHide);
        }
        thumbs.dispose();
        indexer.dispose();
        activity.dispose();
      },
    };
  }
  return current;
}

export function endDriveSession(): void {
  current?.dispose();
  current = null;
}
