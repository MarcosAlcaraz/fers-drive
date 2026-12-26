import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MoveDialog } from '../drive/dialogs';
import type { DriveStore } from '../drive/store';
import type { PickedFile } from '../transfer/pick';
import type { UploadManager } from '../transfer/uploader';
import {
  type IncomingBatch,
  hasIncomingBatch,
  incomingDone,
  subscribeIncoming,
  takeIncomingBatch,
} from './bridge';
import { incomingSource } from './transfer';
import { trackIncomingBatch } from './uploads';

/**
 * Archivos compartidos con la app nativa (change 21): por cada lote, «Subir a…» con el selector de
 * carpetas (por defecto la carpeta actual) y la cola normal de subidas (cifrado, cuota, duplicados,
 * reanudación y errores como siempre). Cancelar libera el lote en la app.
 */
export function IncomingShares({
  store,
  manager,
  ready,
  defaultFolder,
  names,
  startUpload,
  onQueued,
}: {
  store: DriveStore;
  manager: UploadManager;
  ready: boolean;
  defaultFolder: string | null;
  names: (id: string) => string;
  /** Plan, duplicados y cola; `queued` recibe los ids encolados (no se llama si no encola). */
  startUpload: (
    picked: PickedFile[],
    target: string,
    queued: (ids: string[]) => void,
  ) => Promise<void>;
  onQueued: (count: number) => void;
}) {
  const { t } = useTranslation();
  const [batch, setBatch] = useState<IncomingBatch | null>(null);
  const busy = useRef(false);
  const chosen = useRef(false);

  useEffect(() => {
    if (!ready || batch) return;
    const pull = () => {
      if (busy.current || !hasIncomingBatch()) return;
      const next = takeIncomingBatch();
      if (!next) return;
      busy.current = true;
      chosen.current = false;
      setBatch(next);
    };
    pull();
    return subscribeIncoming(pull);
  }, [ready, batch]);

  if (!batch || !defaultFolder) return null;
  const finish = () => {
    busy.current = false;
    setBatch(null);
  };
  return (
    <MoveDialog
      store={store}
      ids={[]}
      startId={defaultFolder}
      names={names}
      title={t('native.incoming.title', { count: batch.files.length })}
      confirmLabel={t('native.incoming.confirm')}
      canChoose={(id) => store.canWrite(id)}
      testId="incoming-dialog"
      onMove={(target) => {
        chosen.current = true;
        const receivedAt = Date.now();
        const picked = batch.files.map((f) => ({ file: incomingSource(f, receivedAt), dirs: [] }));
        let ids: string[] = [];
        void startUpload(picked, target, (queued) => {
          ids = queued;
        }).finally(() => {
          // Sin nada encolado (p. ej. se cerró el diálogo de duplicados), el lote se libera ya.
          trackIncomingBatch(manager, batch.batch, ids);
          if (ids.length > 0) onQueued(ids.length);
        });
      }}
      onClose={() => {
        if (!chosen.current) incomingDone(batch.batch);
        finish();
      }}
    />
  );
}
