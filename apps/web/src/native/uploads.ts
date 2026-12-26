/**
 * Subidas y app nativa (change 21): la actividad de la cola para la notificación de primer plano
 * (`upload.activity`, como mucho una por segundo) y el seguimiento de cada lote compartido hasta
 * avisar `incoming.done`.
 */
import type { UploadManager, UploadStatus } from '../transfer/uploader';
import { incomingDone, reportUploadActivity } from './bridge';

const ACTIVE: UploadStatus[] = ['queued', 'uploading'];

/** Lotes compartidos en curso (se cierran al terminar sus subidas o la sesión). */
const batches = new Map<string, () => void>();

/** Informa a la app de la actividad de la cola de subidas. Devuelve la función para dejarlo. */
export function watchUploadActivity(manager: UploadManager): () => void {
  let wasActive = false;
  const report = () => {
    const tasks = manager.snapshot().filter((t) => t.status !== 'cancelled');
    const active = tasks.some((t) => ACTIVE.includes(t.status));
    if (!active && !wasActive) return;
    wasActive = active;
    reportUploadActivity({
      active,
      done: tasks.filter((t) => t.status === 'done').length,
      total: tasks.length,
    });
  };
  const off = manager.subscribe(report);
  return () => {
    off();
    if (wasActive) reportUploadActivity({ active: false, done: 0, total: 0 });
    for (const close of [...batches.values()]) close();
  };
}

/**
 * Sigue las subidas de un lote compartido y avisa `incoming.done` cuando todas terminan (hechas o
 * canceladas). Mientras alguna está en error se puede reintentar: el lote sigue abierto.
 */
export function trackIncomingBatch(manager: UploadManager, batch: string, ids: string[]): void {
  if (batches.has(batch)) return;
  let off: () => void = () => undefined;
  const close = () => {
    if (!batches.has(batch)) return;
    batches.delete(batch);
    off();
    incomingDone(batch);
  };
  batches.set(batch, close);
  const check = () => {
    const finished = ids.every((id) => {
      const s = manager.statusOf(id);
      return s === undefined || s === 'done' || s === 'cancelled';
    });
    if (finished) close();
  };
  off = manager.subscribe(check);
  check();
}
