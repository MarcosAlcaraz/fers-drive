import type { CryptoOps, OpName, PortLike, RpcRequest, RpcResponse } from './protocol';
import { type CryptoService, serializeError } from './service';

/** Buffers de la respuesta que se pueden transferir (evita copias). Nunca se transfiere un Blob. */
function transferables(value: unknown): Transferable[] {
  if (!value || typeof value !== 'object') return [];
  const out: Transferable[] = [];
  for (const v of Object.values(value)) {
    if (
      v instanceof Uint8Array &&
      v.buffer instanceof ArrayBuffer &&
      v.byteOffset === 0 &&
      v.byteLength === v.buffer.byteLength
    ) {
      out.push(v.buffer);
    }
  }
  return out;
}

/** Lado worker: atiende peticiones del puerto con el servicio. */
export function serveCrypto(port: PortLike, service: CryptoService): void {
  port.onmessage = (event: MessageEvent) => {
    const req = event.data as RpcRequest;
    if (!req || typeof req.id !== 'number' || typeof req.op !== 'string') return;
    service.handle(req.op, req.args).then(
      (result) =>
        port.postMessage(
          { id: req.id, ok: true, result } satisfies RpcResponse,
          transferables(result),
        ),
      (error: unknown) =>
        port.postMessage({
          id: req.id,
          ok: false,
          error: serializeError(error),
        } satisfies RpcResponse),
    );
  };
}

export class CryptoWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CryptoWorkerError';
  }
}

/** Lado hilo principal: llamadas tipadas que devuelven promesas. */
export class CryptoClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  constructor(private readonly port: PortLike & { terminate?: () => void }) {
    port.onmessage = (event: MessageEvent) => {
      const res = event.data as RpcResponse;
      const p = this.pending.get(res?.id);
      if (!p) return;
      this.pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new CryptoWorkerError(res.error.code, res.error.message));
    };
  }

  call<K extends OpName>(op: K, args: CryptoOps[K]['args']): Promise<CryptoOps[K]['result']> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.port.postMessage({ id, op, args } satisfies RpcRequest<K>);
    });
  }

  terminate(): void {
    this.port.terminate?.();
    for (const p of this.pending.values())
      p.reject(new CryptoWorkerError('terminated', 'worker terminado'));
    this.pending.clear();
  }
}
