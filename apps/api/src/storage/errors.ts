/** Errores de la capa de almacenamiento; las rutas HTTP los traducen a códigos estables. */
export type StorageErrorCode =
  | 'invalid_id'
  | 'not_found'
  | 'exists'
  | 'integrity'
  | 'too_large'
  | 'confinement'
  | 'unavailable'
  /** Sin turno de E/S a tiempo (carga): reintentable; nunca marca el destino como no disponible. */
  | 'busy'
  | 'insufficient_storage'
  | 'invalid_root'
  | 'quota_exceeded';

export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

/** Cuota del usuario superada (change 07): lleva las cifras para el cliente (409 `quota_exceeded`). */
export class QuotaExceededError extends StorageError {
  constructor(
    readonly quotaBytes: number,
    readonly usedBytes: number,
    /** false si quien sube no es el propietario: las cifras no se envían al cliente (change 10). */
    readonly disclose: boolean = true,
    /** Quien intentó reservar (para limitar el oráculo de cuota, B3). */
    readonly actorId?: string,
  ) {
    super('quota_exceeded', 'user quota exceeded');
    this.name = 'QuotaExceededError';
  }

  get availableBytes(): number {
    return Math.max(0, this.quotaBytes - this.usedBytes);
  }
}

/** ¿Error por falta de turno de E/S (carga, reintentable)? */
export function isBusy(error: unknown): boolean {
  return error instanceof StorageError && error.code === 'busy';
}
