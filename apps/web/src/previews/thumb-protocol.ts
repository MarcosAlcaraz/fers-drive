import type { RenderedDerivatives } from './render';

/** Derivado descifrado y re-codificado por el worker, listo para un `<img>`. */
export interface VerifiedImage {
  data: Uint8Array;
  mime: string;
}

/** Mensajes hilo principal ↔ worker de miniaturas (change 13). */
export type ThumbJob =
  | { id: number; op: 'image'; blob: Blob }
  | { id: number; op: 'bitmap'; bitmap: ImageBitmap }
  | { id: number; op: 'text'; text: string }
  /** Derivado descifrado: se decodifica aquí (no en el hilo principal) y se re-codifica (M1). */
  | { id: number; op: 'verify'; data: Uint8Array; mime: string; edge: number };

export type ThumbReply =
  | { id: number; ok: true; result: RenderedDerivatives | VerifiedImage }
  | { id: number; ok: false; code: string };
