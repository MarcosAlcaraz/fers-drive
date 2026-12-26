import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVITY_INTERVAL_MS,
  MAX_IN_FLIGHT,
  MAX_PENDING_BATCHES,
  NATIVE_CHUNK_BYTES,
  NativeBridge,
  NativeError,
  type NativePort,
  LONG_REQUEST_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  ackSchema,
  cleanIncomingName,
  externalUrl,
  fromBase64,
  hasIncomingBatch,
  helloSchema,
  initNativeBridge,
  isNativeApp,
  nativeBridge,
  nativeCapabilities,
  nativeUpdate,
  openUpdate,
  reportSession,
  reportUploadActivity,
  resetNativeBridgeForTests,
  saveBeginSchema,
  takeIncomingBatch,
  toBase64,
} from './bridge';
import { cleanMime, incomingSource, nativeSave } from './transfer';
import { pickSaveMode } from '../transfer/download';

const BROWSER_UA = navigator.userAgent;
const APP_UA = `Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile Safari/537.36 FersDriveAndroid/1.4.0`;

type Sent = { v: number; id: string; type: string; [k: string]: unknown };

/** `window.fersDriveNative` falso: guarda lo enviado y deja responder a mano. */
class FakePort implements NativePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  sent: Sent[] = [];
  /** Respuesta automática por tipo (si no, la prueba responde con `reply`). */
  auto: Partial<Record<string, (m: Sent) => unknown>> = {};
  postMessage(message: string) {
    const m = JSON.parse(message) as Sent;
    this.sent.push(m);
    const auto = this.auto[m.type];
    if (auto) {
      const body = auto(m);
      queueMicrotask(() => this.emit({ v: 1, id: m.id, ...(body as object) }));
    }
  }
  emit(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  reply(id: string, body: object) {
    this.emit({ v: 1, id, ...body });
  }
}

function setUa(ua: string) {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true });
}

function installPort(): FakePort {
  const port = new FakePort();
  port.auto.hello = () => ({
    ok: true,
    result: { appVersion: '1.4.0', platform: 'android', features: ['save'] },
  });
  window.fersDriveNative = port;
  setUa(APP_UA);
  return port;
}

afterEach(() => {
  resetNativeBridgeForTests();
  delete window.fersDriveNative;
  setUa(BROWSER_UA);
  vi.useRealTimers();
  localStorage.clear();
});

describe('sin app nativa (navegador normal)', () => {
  it('no detecta nada, no arranca el puente y las descargas siguen como siempre', async () => {
    expect(isNativeApp()).toBe(false);
    await expect(initNativeBridge()).resolves.toBeNull();
    expect(nativeCapabilities()).toBeNull();
    expect(nativeBridge()).toBeNull();
    expect(pickSaveMode()).not.toBe('native');
    // Los avisos no hacen nada ni fallan.
    reportSession({ state: 'signed_out' });
    reportUploadActivity({ active: true, done: 0, total: 1 });
    expect(hasIncomingBatch()).toBe(false);
  });

  it('exige el objeto y el sufijo del user agent', async () => {
    window.fersDriveNative = new FakePort();
    expect(isNativeApp()).toBe(false); // UA de navegador
    setUa(`${BROWSER_UA} FersDriveAndroid/1.0`); // sin semver completo
    expect(isNativeApp()).toBe(false);
    setUa(`${BROWSER_UA} FersDriveAndroid/1.0.0 extra`); // no está al final
    expect(isNativeApp()).toBe(false);
    setUa(`${BROWSER_UA} FersDriveAndroid/1.0.0-beta.2`);
    expect(isNativeApp()).toBe(true);
    delete window.fersDriveNative;
    expect(isNativeApp()).toBe(false);
  });

  it('no acepta un elemento ni una ventana como puerto (DOM clobbering)', () => {
    setUa(APP_UA);
    const el = document.createElement('form');
    el.id = 'fersDriveNative';
    (window as unknown as { fersDriveNative: unknown }).fersDriveNative = el;
    expect(isNativeApp()).toBe(false);
    (window as unknown as { fersDriveNative: unknown }).fersDriveNative = window;
    expect(isNativeApp()).toBe(false);
    (window as unknown as { fersDriveNative: unknown }).fersDriveNative = { postMessage: 'x' };
    expect(isNativeApp()).toBe(false);
    (window as unknown as { fersDriveNative: unknown }).fersDriveNative = () => undefined;
    expect(isNativeApp()).toBe(false);
  });

  it('dentro de un iframe no usa el puente', () => {
    installPort();
    const top = Object.getOwnPropertyDescriptor(window, 'top');
    Object.defineProperty(window, 'top', { value: {}, configurable: true });
    try {
      expect(isNativeApp()).toBe(false);
    } finally {
      if (top) Object.defineProperty(window, 'top', top);
    }
  });
});

describe('arranque', () => {
  it('saluda con hello y expone las capacidades', async () => {
    const port = installPort();
    const hello = await initNativeBridge();
    expect(hello).toEqual({ appVersion: '1.4.0', platform: 'android', features: ['save'] });
    expect(port.sent[0]).toMatchObject({ v: 1, type: 'hello' });
    expect(nativeCapabilities()).toEqual(hello);
    expect(pickSaveMode()).toBe('native');
    // Forzar el modo (pruebas y diagnóstico) sigue mandando.
    localStorage.setItem('fd.saveMode', 'blob');
    expect(pickSaveMode()).toBe('blob');
  });

  it('un hello inválido deja la web como en un navegador', async () => {
    const port = installPort();
    port.auto.hello = () => ({
      ok: true,
      result: { appVersion: '1', platform: 'ios', features: [] },
    });
    await expect(initNativeBridge()).resolves.toBeNull();
    expect(nativeBridge()).toBeNull();
  });
});

describe('NativeBridge', () => {
  let port: FakePort;
  let bridge: NativeBridge;
  beforeEach(() => {
    port = new FakePort();
    bridge = new NativeBridge(port);
  });

  it('correlaciona respuestas por id aunque lleguen desordenadas', async () => {
    const a = bridge.request(
      'save.begin',
      { name: 'a', mime: '', size: 1, mode: 'download' },
      saveBeginSchema,
    );
    const b = bridge.request(
      'save.begin',
      { name: 'b', mime: '', size: 1, mode: 'open' },
      saveBeginSchema,
    );
    const [ma, mb] = port.sent;
    expect(ma!.id).not.toBe(mb!.id);
    port.reply(mb!.id, { ok: true, result: { handle: 'hb' } });
    port.reply(ma!.id, { ok: true, result: { handle: 'ha' } });
    await expect(a).resolves.toEqual({ handle: 'ha' });
    await expect(b).resolves.toEqual({ handle: 'hb' });
    expect(bridge.inFlight).toBe(0);
  });

  it('caduca a los 30 s', async () => {
    vi.useFakeTimers();
    const p = bridge.request('accounts.open', {}, ackSchema);
    const check = expect(p).rejects.toMatchObject({ code: 'timeout' });
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS - 1);
    expect(bridge.inFlight).toBe(1);
    vi.advanceTimersByTime(1);
    await check;
    expect(bridge.inFlight).toBe(0);
    // Una respuesta tardía se ignora.
    port.reply(port.sent[0]!.id, { ok: true });
  });

  it('save.begin e incoming.read esperan 120 s; un handle tardío se libera con save.abort', async () => {
    vi.useFakeTimers();
    const p = installPort();
    p.auto.hello = undefined;
    window.fersDriveNative = p;
    const init = initNativeBridge();
    p.reply(p.sent[0]!.id, {
      ok: true,
      result: { appVersion: '1.4.0', platform: 'android', features: [] },
    });
    await init;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(4)) });
    const save = nativeSave({ name: 'a.txt', mime: 'text/plain', size: 4 }, stream, 'download');
    const check = expect(save).rejects.toMatchObject({ code: 'timeout' });
    const begin = p.sent.find((m) => m.type === 'save.begin')!;
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    expect(p.sent.some((m) => m.type === 'save.abort')).toBe(false);
    vi.advanceTimersByTime(LONG_REQUEST_TIMEOUT_MS - REQUEST_TIMEOUT_MS);
    await check;
    // Llega tarde: la web lo libera.
    p.reply(begin.id, { ok: true, result: { handle: 'tarde' } });
    expect(p.sent.filter((m) => m.type === 'save.abort')).toEqual([
      expect.objectContaining({ handle: 'tarde' }),
    ]);
    // Una segunda respuesta con el mismo id ya no hace nada.
    p.reply(begin.id, { ok: true, result: { handle: 'tarde' } });
    expect(p.sent.filter((m) => m.type === 'save.abort')).toHaveLength(1);

    const src = incomingSource({ token: 't', name: 'n', mime: '', size: 10 });
    const read = src.readRange(0, 10);
    const readCheck = expect(read).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(LONG_REQUEST_TIMEOUT_MS - 1);
    expect(p.sent.filter((m) => m.type === 'incoming.read')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await readCheck;
  });

  it('acota las peticiones en vuelo', async () => {
    for (let i = 0; i < MAX_IN_FLIGHT; i++)
      void bridge.request('accounts.open', {}, ackSchema).catch(() => undefined);
    await expect(bridge.request('accounts.open', {}, ackSchema)).rejects.toMatchObject({
      code: 'too_many_requests',
    });
    expect(port.sent).toHaveLength(MAX_IN_FLIGHT);
  });

  it('valida: ignora mensajes mal formados y rechaza resultados inválidos', async () => {
    const p = bridge.request('hello', {}, helloSchema);
    const id = port.sent[0]!.id;
    // Basura, otra versión, sin id conocido, demasiado grande o no texto: se ignoran.
    port.emit('no es json');
    port.emit({ v: 2, id, ok: true, result: {} });
    port.emit({ v: 1, id: 'otro', ok: true });
    port.emit(JSON.stringify({ v: 1, id, ok: true, pad: 'x'.repeat(1_100_000) }));
    port.onmessage?.({ data: { v: 1, id, ok: true } });
    expect(bridge.inFlight).toBe(1);
    port.reply(id, {
      ok: true,
      result: { appVersion: 'x', platform: 'android', features: 'save' },
    });
    await expect(p).rejects.toMatchObject({ code: 'invalid_message' });
  });

  it('un error del nativo llega como NativeError con su código', async () => {
    const p1 = bridge.request(
      'save.begin',
      { name: 'a', mime: '', size: 0, mode: 'share' },
      saveBeginSchema,
    );
    port.reply(port.sent[0]!.id, { ok: false, error: { code: 'cancelled', message: 'x' } });
    await expect(p1).rejects.toEqual(new NativeError('cancelled'));
    const p2 = bridge.request('accounts.open', {}, ackSchema);
    port.reply(port.sent[1]!.id, { ok: false, error: 'no permitido!' });
    await expect(p2).rejects.toMatchObject({ code: 'native_error' });
  });

  it('eventos: solo los conocidos y válidos llegan a los oyentes', () => {
    const got: unknown[] = [];
    bridge.on('incoming.files', (b) => got.push(b));
    port.emit({ v: 1, type: 'event', event: 'desconocido', batch: 'x' });
    port.emit({ v: 1, type: 'event', event: 'incoming.files', batch: 'b', files: [] });
    port.emit({
      v: 1,
      type: 'event',
      event: 'incoming.files',
      batch: 'b',
      files: [{ token: 't', name: 'a.txt', mime: 'text/plain', size: -1 }],
    });
    port.emit({
      v: 1,
      type: 'event',
      event: 'incoming.files',
      batch: 'b',
      files: [{ token: 't', name: 'a.txt', mime: 'text/plain', size: 3 }],
    });
    expect(got).toEqual([
      { batch: 'b', files: [{ token: 't', name: 'a.txt', mime: 'text/plain', size: 3 }] },
    ]);
  });
});

describe('lotes compartidos', () => {
  const batch = (id: string) => ({
    v: 1,
    type: 'event',
    event: 'incoming.files',
    batch: id,
    files: [{ token: `t-${id}`, name: 'x', mime: '', size: 1 }],
  });

  it('se encolan sin repetir y, si hay demasiados, se liberan enseguida', async () => {
    const port = installPort();
    await initNativeBridge();
    port.emit(batch('a'));
    port.emit(batch('a'));
    for (let i = 1; i < MAX_PENDING_BATCHES + 1; i++) port.emit(batch(`b${i}`));
    expect(port.sent.filter((m) => m.type === 'incoming.done')).toEqual([
      expect.objectContaining({ batch: `b${MAX_PENDING_BATCHES}` }),
    ]);
    expect(takeIncomingBatch()?.batch).toBe('a');
  });

  it('dos lecturas a la vez no se intercalan (cada grupo se lee seguido)', async () => {
    const port = installPort();
    const data = new Uint8Array(3 * NATIVE_CHUNK_BYTES);
    port.auto['incoming.read'] = (m) => ({
      ok: true,
      result: {
        dataB64: toBase64(data.subarray(0, m.length as number)),
        eof: false,
      },
    });
    await initNativeBridge();
    const a = incomingSource({ token: 'a', name: 'a', mime: '', size: data.length });
    const b = incomingSource({ token: 'b', name: 'b', mime: '', size: data.length });
    await Promise.all([
      a.readRange(0, 2 * NATIVE_CHUNK_BYTES),
      b.readRange(0, 2 * NATIVE_CHUNK_BYTES),
    ]);
    const tokens = port.sent.filter((m) => m.type === 'incoming.read').map((m) => m.token);
    expect(tokens).toEqual(['a', 'a', 'b', 'b']);
  });

  it('lee un archivo compartido por rangos de 512 KiB como fuente de subida', async () => {
    const port = installPort();
    const data = new Uint8Array(NATIVE_CHUNK_BYTES + 1000).map((_, i) => i & 0xff);
    port.auto['incoming.read'] = (m) => {
      const off = m.offset as number;
      const part = data.subarray(off, off + (m.length as number));
      return {
        ok: true,
        result: { dataB64: toBase64(part), eof: off + part.length >= data.length },
      };
    };
    await initNativeBridge();
    const src = incomingSource(
      { token: 'tk', name: '../a\u0000b/c.txt', mime: 'text/plain', size: data.length },
      5,
    );
    expect(src).toMatchObject({
      remote: true,
      name: '.._a_b_c.txt',
      size: data.length,
      lastModified: 5,
    });
    const blob = await src.readRange(100, data.length);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data.subarray(100));
    const reads = port.sent.filter((m) => m.type === 'incoming.read');
    expect(reads.map((m) => [m.offset, m.length])).toEqual([
      [100, NATIVE_CHUNK_BYTES],
      [100 + NATIVE_CHUNK_BYTES, data.length - 100 - NATIVE_CHUNK_BYTES],
    ]);
    // Más bytes de los pedidos o un final prematuro fallan.
    port.auto['incoming.read'] = () => ({
      ok: true,
      result: { dataB64: toBase64(new Uint8Array(4)), eof: false },
    });
    await expect(src.readRange(0, 2)).rejects.toMatchObject({ code: 'invalid_message' });
    port.auto['incoming.read'] = () => ({
      ok: true,
      result: { dataB64: toBase64(new Uint8Array(1)), eof: true },
    });
    await expect(src.readRange(0, 2)).rejects.toMatchObject({ code: 'file_changed' });
  });
});

describe('guardar por la app', () => {
  it('trocea el claro en 512 KiB, en orden y confirmados, y cierra con save.end', async () => {
    const port = installPort();
    port.auto['save.begin'] = () => ({ ok: true, result: { handle: 'h1' } });
    port.auto['save.chunk'] = () => ({ ok: true });
    port.auto['save.end'] = () => ({ ok: true, result: { ok: true } });
    await initNativeBridge();
    const size = 2 * NATIVE_CHUNK_BYTES + 77;
    const data = new Uint8Array(size).map((_, i) => (i * 3) & 0xff);
    // Trozos de entrada de tamaños irregulares.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < size; i += 300_000) c.enqueue(data.slice(i, i + 300_000));
        c.close();
      },
    });
    await nativeSave({ name: 'a.bin', mime: '', size }, stream, 'open');
    const begin = port.sent.find((m) => m.type === 'save.begin')!;
    expect(begin).toMatchObject({
      name: 'a.bin',
      mime: 'application/octet-stream',
      size,
      mode: 'open',
    });
    const chunks = port.sent.filter((m) => m.type === 'save.chunk');
    expect(chunks.map((c) => c.seq)).toEqual([0, 1, 2]);
    const bytes = chunks.map((c) => fromBase64(c.dataB64 as string));
    expect(bytes.map((b) => b.length)).toEqual([NATIVE_CHUNK_BYTES, NATIVE_CHUNK_BYTES, 77]);
    const joined = new Uint8Array(size);
    let off = 0;
    for (const b of bytes) {
      joined.set(b, off);
      off += b.length;
    }
    expect(joined).toEqual(data);
    expect(port.sent.at(-1)).toMatchObject({ type: 'save.end', handle: 'h1' });
  });

  it('si un trozo falla, aborta y cancela el stream; si el usuario cancela, no envía nada', async () => {
    const port = installPort();
    port.auto['save.begin'] = () => ({ ok: true, result: { handle: 'h2' } });
    port.auto['save.chunk'] = () => ({ ok: false, error: 'disk_full' });
    await initNativeBridge();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(NATIVE_CHUNK_BYTES));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      nativeSave({ name: 'b', mime: 'x/y', size: 9e6 }, stream, 'download'),
    ).rejects.toMatchObject({
      code: 'disk_full',
    });
    expect(cancelled).toBe(true);
    expect(port.sent.at(-1)).toMatchObject({ type: 'save.abort', handle: 'h2' });

    port.auto['save.begin'] = () => ({ ok: false, error: 'cancelled' });
    const before = port.sent.length;
    await expect(
      nativeSave(
        { name: 'c', mime: '', size: 1 },
        new ReadableStream({ start: (c) => c.close() }),
        'share',
      ),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(port.sent.slice(before).map((m) => m.type)).toEqual(['save.begin']);
  });
});

describe('avisos', () => {
  it('upload.activity: como mucho uno por segundo y siempre el último estado', async () => {
    const port = installPort();
    await initNativeBridge();
    vi.useFakeTimers();
    const activity = () => port.sent.filter((m) => m.type === 'upload.activity');
    reportUploadActivity({ active: true, done: 0, total: 3 });
    reportUploadActivity({ active: true, done: 1, total: 3 });
    reportUploadActivity({ active: true, done: 2, total: 3 });
    expect(activity()).toHaveLength(1);
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    expect(activity().map((m) => m.done)).toEqual([0, 2]);
    // El mismo estado no se repite.
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    reportUploadActivity({ active: true, done: 2, total: 3 });
    expect(activity()).toHaveLength(2);
    reportUploadActivity({ active: false, done: 3, total: 3 });
    expect(activity().at(-1)).toMatchObject({ active: false, done: 3, total: 3 });
  });

  it('session.changed solo lleva estado, usuario y servidor', async () => {
    const port = installPort();
    await initNativeBridge();
    reportSession({ state: 'signed_in', username: 'ana', serverName: 'Mi nube' });
    reportSession({ state: 'signed_out' });
    const msgs = port.sent.filter((m) => m.type === 'session.changed');
    expect(msgs.map(({ id: _id, ...m }) => m)).toEqual([
      { v: 1, type: 'session.changed', state: 'signed_in', username: 'ana', serverName: 'Mi nube' },
      { v: 1, type: 'session.changed', state: 'signed_out' },
    ]);
  });

  it('versión nueva: se guarda aunque llegue antes que hello y la app pone la dirección', async () => {
    const port = installPort();
    port.auto.hello = undefined;
    port.auto['update.open'] = () => ({ ok: true });
    const event = (version: unknown) =>
      port.emit({ v: 1, type: 'event', event: 'update.available', version });
    const ready = initNativeBridge();
    event('0.3.0');
    expect(nativeUpdate()).toBeNull();
    port.reply(port.sent.find((m) => m.type === 'hello')!.id, {
      ok: true,
      result: { appVersion: '0.2.1', platform: 'android', features: ['update'] },
    });
    await ready;
    expect(nativeUpdate()).toBe('0.3.0');
    event('<b>9</b>');
    expect(nativeUpdate()).toBe('0.3.0');
    await openUpdate();
    const { id, ...sent } = port.sent.at(-1)!;
    expect(id).toBeTruthy();
    expect(sent).toEqual({ v: 1, type: 'update.open' });
    event(null);
    expect(nativeUpdate()).toBeNull();
  });

  it('enlaces a otro origen se abren con external.open', async () => {
    const port = installPort();
    port.auto['external.open'] = () => ({ ok: true });
    await initNativeBridge();
    expect(externalUrl('/about')).toBeNull();
    expect(externalUrl('blob:http://localhost/x')).toBeNull();
    expect(externalUrl('http://example.org/src')).toBeNull();
    expect(externalUrl('mailto:a@example.com')).toBeNull();
    expect(externalUrl('https://example.org/src')).toBe('https://example.org/src');
    const a = document.createElement('a');
    a.href = 'https://example.org/code';
    a.textContent = 'código';
    document.body.append(a);
    const inner = document.createElement('a');
    inner.href = '/settings';
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    document.body.append(inner);
    try {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      a.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      const same = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      inner.dispatchEvent(same);
      expect(same.defaultPrevented).toBe(false);
      expect(port.sent.filter((m) => m.type === 'external.open')).toEqual([
        expect.objectContaining({ url: 'https://example.org/code' }),
      ]);
      expect(open).not.toHaveBeenCalled();
      // Si la app rechaza la URL, se abre como en un navegador: el toque nunca se queda sin efecto.
      port.auto['external.open'] = () => ({ ok: false, error: { code: 'url_not_allowed' } });
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() =>
        expect(open).toHaveBeenCalledWith('https://example.org/code', '_blank', 'noopener'),
      );
    } finally {
      open.mockRestore();
      a.remove();
      inner.remove();
    }
  });
});

describe('utilidades', () => {
  it('base64 de ida y vuelta y nombres limpios', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(() => fromBase64('%%%')).toThrow(NativeError);
    expect(cleanIncomingName('  foto.jpg ')).toBe('foto.jpg');
    expect(cleanMime('Text/Plain; charset=utf-8')).toBe('text/plain');
    expect(cleanMime('')).toBe('application/octet-stream');
    expect(cleanMime('no es mime')).toBe('application/octet-stream');
    expect(cleanIncomingName('..')).toBe('archivo');
    expect([...cleanIncomingName('x'.repeat(400))]).toHaveLength(255);
    // Anulación y aislamiento bidireccional y otros Cf (disfrazan la extensión): fuera.
    expect(cleanIncomingName('factura\u202Efdp.exe')).toBe('facturafdp.exe');
    expect(cleanIncomingName('a\u2066b\u2069c\u200Bd\uFEFF.txt')).toBe('abcd.txt');
    expect(cleanIncomingName('\u202A\u202B\u202C\u202D')).toBe('archivo');
    expect(cleanIncomingName('a\u0085b')).toBe('a_b');
  });
});
