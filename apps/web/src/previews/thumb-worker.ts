/// <reference lib="webworker" />
/**
 * Worker de miniaturas (change 13): decodifica contenido no confiable lejos del hilo principal y
 * del worker de cripto (que guarda las claves). Sin red ni claves: recibe bytes o un `ImageBitmap`
 * y devuelve la miniatura y la vista previa re-codificadas. Si se pasa de tiempo, el hilo
 * principal lo termina y crea otro.
 */
import {
  RenderError,
  type RenderedDerivatives,
  renderDrawable,
  renderImageBlob,
  renderText,
  verifyDerivative,
} from './render';
import type { ThumbJob, ThumbReply } from './thumb-protocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (event: MessageEvent<ThumbJob>) => {
  const job = event.data;
  let reply: ThumbReply;
  try {
    if (job.op === 'verify') {
      const v = await verifyDerivative(job.data, job.mime, job.edge);
      reply = { id: job.id, ok: true, result: v };
      scope.postMessage(reply, [v.data.buffer]);
      return;
    }
    let out: RenderedDerivatives;
    if (job.op === 'image') out = await renderImageBlob(job.blob);
    else if (job.op === 'bitmap') {
      try {
        out = await renderDrawable(job.bitmap);
      } finally {
        job.bitmap.close();
      }
    } else out = await renderText(job.text);
    reply = { id: job.id, ok: true, result: out };
    scope.postMessage(reply, [out.thumb.buffer, out.preview.buffer]);
  } catch (error) {
    reply = {
      id: job.id,
      ok: false,
      code: error instanceof RenderError ? error.code : 'decode_failed',
    };
    scope.postMessage(reply);
  }
};
