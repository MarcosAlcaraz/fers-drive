/** Error criptográfico con un código estable (los mensajes no incluyen secretos). */
export class CryptoError extends Error {
  readonly code: CryptoErrorCode;
  constructor(code: CryptoErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'CryptoError';
    this.code = code;
  }
}

export type CryptoErrorCode =
  | 'kdf_below_floor'
  | 'kdf_above_limit'
  | 'kdf_unsupported'
  | 'invalid_recovery_key'
  | 'recovery_checksum'
  | 'invalid_envelope'
  | 'unsupported_envelope'
  | 'decrypt_failed'
  | 'context_mismatch'
  | 'invalid_signature'
  | 'invalid_header'
  | 'header_commit'
  | 'chunk_failed'
  | 'truncated'
  | 'trailing_data'
  | 'invalid_range'
  | 'size_mismatch'
  | 'invalid_metadata'
  | 'invalid_argument'
  /** Change 17: hay nodos importados sin aceptar en el subárbol (se aceptan antes de rotar). */
  | 'import_pending';
