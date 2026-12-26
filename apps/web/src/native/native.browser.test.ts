/**
 * Puente nativo en navegadores reales (change 21): con un `window.fersDriveNative` falso, guardar
 * por trozos un stream grande y leer por rangos un archivo compartido (base64, Blob y streams de
 * cada motor). El camino completo con cifrado y servidor está en e2e/mobile.spec.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  NATIVE_CHUNK_BYTES,
  type NativePort,
  fromBase64,
  initNativeBridge,
  isNativeApp,
  resetNativeBridgeForTests,
  toBase64,
} from './bridge';
import { incomingSource, nativeSave } from './transfer';

type Msg = { v: number; id: string; type: string; [k: string]: unknown };

const realUa = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent')!;

function fakeNative(files: Record<string, Uint8Array>) {
  const sent: Msg[] = [];
  const saved: Uint8Array[] = [];
  const port: NativePort = {
    onmessage: null,
    postMessage(raw) {
      const m = JSON.parse(raw) as Msg;
      sent.push(m);
      let body: object | null = null;
      if (m.type === 'hello') {
        body = { ok: true, result: { appVersion: '1.0.0', platform: 'android', features: [] } };
      } else if (m.type === 'save.begin') body = { ok: true, result: { handle: 'h' } };
      else if (m.type === 'save.chunk') {
        saved.push(fromBase64(m.dataB64 as string));
        body = { ok: true };
      } else if (m.type === 'save.end') body = { ok: true, result: { ok: true } };
      else if (m.type === 'incoming.read') {
        const data = files[m.token as string]!;
        const off = m.offset as number;
        const part = data.subarray(off, off + (m.length as number));
        body = {
          ok: true,
          result: { dataB64: toBase64(part), eof: off + part.length >= data.length },
        };
      }
      if (body) {
        const reply = JSON.stringify({ v: 1, id: m.id, ...body });
        setTimeout(() => port.onmessage?.({ data: reply }), 0);
      }
    },
  };
  window.fersDriveNative = port;
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    get: () => `${realUa.get!.call(navigator)} FersDriveAndroid/1.0.0`,
  });
  return { sent, saved, port };
}

afterEach(() => {
  resetNativeBridgeForTests();
  delete window.fersDriveNative;
  delete (navigator as { userAgent?: string }).userAgent;
});

const pattern = (n: number, k: number) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * k + (i >> 9)) & 0xff;
  return out;
};

describe('puente nativo en el navegador', () => {
  it('guarda un stream de 3 MiB en trozos de 512 KiB idénticos al original', async () => {
    const { saved, sent, port } = fakeNative({});
    // Las pruebas de navegador corren en un iframe: ahí el puente no se activa nunca.
    expect(isNativeApp()).toBe(false);
    expect(await initNativeBridge({ testPort: port })).not.toBeNull();
    const data = pattern(3 * 2 ** 20 + 123, 7);
    const blob = new Blob([data]);
    await nativeSave(
      { name: 'x.bin', mime: 'application/octet-stream', size: data.length },
      blob.stream(),
      'download',
    );
    expect(
      saved.every((c, i) => c.length === (i < saved.length - 1 ? NATIVE_CHUNK_BYTES : 123)),
    ).toBe(true);
    const joined = new Uint8Array(await new Blob(saved as Uint8Array<ArrayBuffer>[]).arrayBuffer());
    expect(joined.length).toBe(data.length);
    expect(joined.every((b, i) => b === data[i])).toBe(true);
    expect(sent.at(-1)?.type).toBe('save.end');
  });

  it('lee un archivo compartido de 1,5 MiB por rangos como fuente de subida', async () => {
    const data = pattern(1.5 * 2 ** 20 + 9, 13);
    const { sent, port } = fakeNative({ tok: data });
    await initNativeBridge({ testPort: port });
    const src = incomingSource({
      token: 'tok',
      name: 'video.mp4',
      mime: 'video/mp4',
      size: data.length,
    });
    // Un grupo de subida a partir del primer MiB, como lo pide la cola de subidas.
    const part = new Uint8Array(await (await src.readRange(2 ** 20, data.length)).arrayBuffer());
    expect(part.length).toBe(data.length - 2 ** 20);
    expect(part.every((b, i) => b === data[2 ** 20 + i])).toBe(true);
    const reads = sent.filter((m) => m.type === 'incoming.read');
    expect(reads.every((m) => (m.length as number) <= NATIVE_CHUNK_BYTES)).toBe(true);
  });
});
