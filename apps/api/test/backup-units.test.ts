import { describe, expect, it } from 'vitest';
import {
  dumpName,
  parseDumpName,
  pickDump,
  selectExpiredDumps,
  sortDumps,
} from '../src/backup/layout.js';
import {
  DAILY_GRACE_MS,
  isDue,
  latestDailyOccurrence,
  nextDailyOccurrence,
  nextRunAt,
  staleAfterMs,
  zonedToUtc,
} from '../src/backup/schedule.js';
import {
  ManifestError,
  checkMac,
  macManifest,
  manifestKey,
  validateManifest,
} from '../src/backup/integrity.js';
import { validateRestoreRoots } from '../src/backup/restore.js';
import {
  type Manifest,
  Throttle,
  retainedIds,
  runPool,
  selectMissing,
} from '../src/backup/service.js';

const H = 3600_000;
const D = 24 * H;

describe('programación', () => {
  it('convierte horas de pared con zona horaria y cambios de horario', () => {
    expect(zonedToUtc({ year: 2026, month: 12, day: 24, hour: 3, minute: 30 }, 'UTC')).toBe(
      Date.UTC(2026, 11, 24, 3, 30),
    );
    // Ciudad de México: UTC-6 todo el año.
    expect(
      zonedToUtc({ year: 2026, month: 7, day: 1, hour: 3, minute: 30 }, 'America/Mexico_City'),
    ).toBe(Date.UTC(2026, 6, 1, 9, 30));
    // Madrid: invierno UTC+1, verano UTC+2.
    expect(
      zonedToUtc({ year: 2026, month: 1, day: 15, hour: 3, minute: 30 }, 'Europe/Madrid'),
    ).toBe(Date.UTC(2026, 0, 15, 2, 30));
    expect(
      zonedToUtc({ year: 2026, month: 7, day: 15, hour: 3, minute: 30 }, 'Europe/Madrid'),
    ).toBe(Date.UTC(2026, 6, 15, 1, 30));
    // 02:30 no existe el 29-03-2026 en Madrid (salto 02:00 → 03:00): cae en una hora válida.
    const gap = zonedToUtc({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, 'Europe/Madrid');
    expect([Date.UTC(2026, 2, 29, 0, 30), Date.UTC(2026, 2, 29, 1, 30)]).toContain(gap);
  });

  it('última y siguiente ocurrencia diaria', () => {
    const now = Date.UTC(2026, 11, 24, 10, 0);
    expect(latestDailyOccurrence(now, '03:30', 'UTC')).toBe(Date.UTC(2026, 11, 24, 3, 30));
    expect(latestDailyOccurrence(now, '23:00', 'UTC')).toBe(Date.UTC(2026, 11, 23, 23, 0));
    expect(nextDailyOccurrence(now, '03:30', 'UTC')).toBe(Date.UTC(2026, 11, 25, 3, 30));
    expect(nextDailyOccurrence(now, '23:00', 'UTC')).toBe(Date.UTC(2026, 11, 24, 23, 0));
  });

  it('diario: toca dentro del margen y una sola vez', () => {
    const s = { mode: 'daily', time: '03:30' } as const;
    const at = Date.UTC(2026, 11, 24, 3, 30);
    expect(isDue(s, 'UTC', at - 60_000, { lastStart: null })).toBe(false);
    expect(isDue(s, 'UTC', at, { lastStart: null })).toBe(true);
    expect(isDue(s, 'UTC', at + DAILY_GRACE_MS - 1, { lastStart: at - D })).toBe(true);
    expect(isDue(s, 'UTC', at + DAILY_GRACE_MS, { lastStart: at - D })).toBe(false);
    expect(isDue(s, 'UTC', at + 60_000, { lastStart: at + 1000 })).toBe(false);
    expect(nextRunAt(s, 'UTC', at + 2 * H, { lastStart: at })).toBe(at + D);
  });

  it('cada N horas y manual', () => {
    const s = { mode: 'interval', hours: 6 } as const;
    expect(isDue(s, 'UTC', 0, { lastStart: null })).toBe(true);
    expect(isDue(s, 'UTC', 6 * H - 1, { lastStart: 0 })).toBe(false);
    expect(isDue(s, 'UTC', 6 * H, { lastStart: 0 })).toBe(true);
    expect(nextRunAt(s, 'UTC', H, { lastStart: 0 })).toBe(6 * H);
    expect(isDue({ mode: 'manual' }, 'UTC', 0, { lastStart: null })).toBe(false);
    expect(nextRunAt({ mode: 'manual' }, 'UTC', 0, { lastStart: null })).toBeNull();
    expect(staleAfterMs({ mode: 'manual' })).toBeNull();
    expect(staleAfterMs(s)).toBe(12 * H);
    expect(staleAfterMs({ mode: 'daily', time: '01:00' })).toBe(48 * H);
  });
});

describe('volcados y retención', () => {
  it('nombres ordenables y reversibles', () => {
    const t = Date.UTC(2026, 11, 24, 3, 30, 5);
    expect(dumpName(t)).toBe('20261224T033005Z');
    expect(dumpName(t, 2)).toBe('20261224T033005Z-2');
    expect(parseDumpName('20261224T033005Z-2')).toBe(t);
    for (const bad of ['x', '20261224T033005Z.partial', '../20261224T033005Z', '20261224T033005']) {
      expect(parseDumpName(bad)).toBeNull();
    }
  });

  const d = (name: string) => ({ name, createdAt: parseDumpName(name)! });

  it('caducan los más antiguos que la retención, nunca el último', () => {
    const dumps = [d('20261201T000000Z'), d('20261220T000000Z'), d('20261223T000000Z')];
    const now = Date.UTC(2026, 11, 24);
    expect(selectExpiredDumps(dumps, now, 14).map((x) => x.name)).toEqual(['20261201T000000Z']);
    expect(selectExpiredDumps(dumps, now, 1).map((x) => x.name)).toEqual([
      '20261201T000000Z',
      '20261220T000000Z',
    ]);
    // Aunque todos estén caducados, el último se queda.
    expect(selectExpiredDumps(dumps, now + 365 * D, 14)).toHaveLength(2);
    expect(selectExpiredDumps([], now, 14)).toEqual([]);
  });

  it('elige el volcado a restaurar por nombre, fecha o instante', () => {
    const dumps = sortDumps([
      d('20261223T033000Z'),
      d('20261222T033000Z'),
      d('20261223T033000Z-1'),
      d('20261224T033000Z'),
    ]);
    expect(pickDump(dumps)?.name).toBe('20261224T033000Z');
    expect(pickDump(dumps, '20261222T033000Z')?.name).toBe('20261222T033000Z');
    expect(pickDump(dumps, '2026-12-23')?.name).toBe('20261223T033000Z-1');
    expect(pickDump(dumps, '2026-12-23T03:00:00Z')?.name).toBe('20261222T033000Z');
    expect(pickDump(dumps, '2026-12-01')).toBeNull();
    expect(pickDump(dumps, 'ayer')).toBeNull();
  });

  it('selección incremental por id y tamaño, y blobs retenidos', () => {
    const known = new Map([
      ['a', { s: 10 }],
      ['b', { s: 20 }],
    ]);
    const snap = [
      { id: 'a', s: 10 },
      { id: 'b', s: 21 },
      { id: 'c', s: 5 },
    ];
    expect(selectMissing(snap, known).map((o) => o.id)).toEqual(['b', 'c']);
    expect([...retainedIds([['a', 'b'], ['b', 'c'], []])].sort()).toEqual(['a', 'b', 'c']);
  });

  it('el límite de ancho de banda espera lo necesario', async () => {
    let now = 0;
    const t = new Throttle(1000, () => now);
    const start = Date.now();
    await t.take(1000); // dentro de la ráfaga de 1 s
    expect(Date.now() - start).toBeLessThan(50);
    await t.take(100); // 100 ms por encima
    expect(Date.now() - start).toBeGreaterThanOrEqual(90);
    now = 10_000;
    const later = Date.now();
    await t.take(500);
    expect(Date.now() - later).toBeLessThan(50);
    await new Throttle(0).take(1e12); // sin tope
  });
});

describe('revisión de seguridad', () => {
  it('M1: al primer fallo no se empieza ningún elemento más y se espera a los que corren', async () => {
    const started: number[] = [];
    let finished = 0;
    const run = runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      if (n === 1) throw new Error('boom');
      await new Promise((r) => setTimeout(r, 30));
      finished++;
    });
    await expect(run).rejects.toThrow('boom');
    // El trabajador 2 estaba en curso y terminó; nadie empezó el 3.
    expect(started).toEqual([1, 2]);
    expect(finished).toBe(1);
  });

  it('M1: una señal abortada para el reparto', async () => {
    const ac = new AbortController();
    const seen: number[] = [];
    const run = runPool(
      [1, 2, 3],
      1,
      async (n) => {
        seen.push(n);
        ac.abort(new Error('timeout'));
      },
      ac.signal,
    );
    await expect(run).rejects.toThrow('timeout');
    expect(seen).toEqual([1]);
  });

  const base = (): Manifest =>
    ({
      format: 'fers-drive-backup',
      formatVersion: 1,
      name: '20261224T033000Z',
      createdAt: '2026-12-24T03:30:00.000Z',
      appVersion: '0.1.0',
      migrations: { count: 5, lastTag: '0004_respaldos', lastHash: null },
      tables: [
        {
          name: 'users',
          columns: ['id'],
          rows: 1,
          file: 'users.copy.gz',
          bytes: 10,
          sha256: 'a'.repeat(64),
        },
      ],
      excludedTables: [],
      sequences: [{ name: 'node_change_seq', value: '3' }],
      objects: {
        file: 'objects.jsonl.gz',
        count: 0,
        bytes: 1,
        sha256: 'b'.repeat(64),
        missing: [],
      },
      storageTargets: [],
      secretsNotIncluded: [],
    }) as Manifest;

  it('B2: valida nombres de archivo, tablas conocidas e índice fijo', async () => {
    await expect(validateManifest(base(), '20261224T033000Z')).resolves.toBeUndefined();
    const cases: [string, (m: Manifest) => void][] = [
      ['ruta en el archivo', (m) => (m.tables[0]!.file = '../users.copy.gz')],
      ['archivo de otra tabla', (m) => (m.tables[0]!.file = 'nodes.copy.gz')],
      [
        'tabla desconocida',
        (m) => {
          m.tables[0]!.name = 'pg_authid';
          m.tables[0]!.file = 'pg_authid.copy.gz';
        },
      ],
      [
        'tabla de una migración posterior',
        (m) => {
          m.migrations.count = 3;
          m.tables[0]!.name = 'backup_destinations';
          m.tables[0]!.file = 'backup_destinations.copy.gz';
        },
      ],
      ['columna rara', (m) => (m.tables[0]!.columns = ['id"; drop table users; --'])],
      ['índice con otro nombre', (m) => (m.objects.file = '../../etc/passwd')],
      ['nombre distinto del directorio', (m) => (m.name = '20261224T033001Z')],
      ['versión nueva', (m) => (m.migrations.count = 999)],
      ['secuencia rara', (m) => (m.sequences[0]!.name = 'x"y')],
      ['objeto ausente inválido', (m) => (m.objects.missing = ['../x'])],
    ];
    for (const [why, mutate] of cases) {
      const m = base();
      mutate(m);
      await expect(validateManifest(m, '20261224T033000Z'), why).rejects.toBeInstanceOf(
        ManifestError,
      );
    }
  });

  it('B3: HMAC del manifiesto con clave derivada', () => {
    const key = manifestKey('secreto-de-servidor-0123456789-abcdef');
    const bytes = Buffer.from('{"a":1}');
    const mac = macManifest(key, bytes);
    expect(checkMac(key, bytes, mac)).toBe(true);
    expect(checkMac(key, Buffer.from('{"a":2}'), mac)).toBe(false);
    expect(checkMac(manifestKey('otro-secreto-de-servidor-0123456789'), bytes, mac)).toBe(false);
    expect(checkMac(key, bytes, 'zz')).toBe(false);
  });

  it('B1: raíces de restauración solapadas entre sí o con el respaldo', async () => {
    const opts = { denyPaths: ['/etc'], appDir: '/srv/app', backupRoot: '/mnt/backup' };
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    await expect(
      validateRestoreRoots(
        new Map([
          [a, '/data/x'],
          [b, '/data/x/y'],
        ]),
        opts,
      ),
    ).rejects.toThrow(/overlap/);
    await expect(validateRestoreRoots(new Map([[a, '/mnt']]), opts)).rejects.toThrow(/backup/);
    await expect(validateRestoreRoots(new Map([[a, 'rel/x']]), opts)).rejects.toThrow(/absolute/);
    const ok = await validateRestoreRoots(
      new Map([
        [a, '/data/x'],
        [b, '/data/y'],
      ]),
      opts,
    );
    expect(ok.size).toBe(2);
  });
});
