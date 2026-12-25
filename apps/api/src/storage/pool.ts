import type { StoragePoolMode } from '@fers-drive/shared';

/**
 * Colocación en el pool (change 18, D-035): funciones puras sobre el estado de los destinos, para
 * poder probar cada modo sin discos.
 */
export interface PlacementCandidate {
  id: string;
  priority: number;
  /** Orden de alta (desempate estable). */
  createdAt: number;
  /** Sistema de archivos (st_dev); null si no se conoce. */
  device: number | null;
  /**
   * Bytes que aún se pueden escribir sin bajar del espacio libre mínimo: libre del sistema de
   * archivos − reservado sin escribir en ese sistema − mínimo.
   */
  headroom: number;
  /** Bytes que quedan hasta la capacidad propia del destino (null = sin tope). */
  capacityLeft: number | null;
}

export function fits(c: PlacementCandidate, bytes: number): boolean {
  return c.headroom >= bytes && (c.capacityLeft === null || c.capacityLeft >= bytes);
}

/**
 * Candidatos que admiten `bytes`, del preferido al último, según el modo:
 * - `spread` y `mirror` (copia principal): más espacio útil primero, luego prioridad;
 * - `fill`: mayor prioridad primero (y el más antiguo), sin mirar el espacio salvo para caber.
 */
export function rankForWrite(
  mode: StoragePoolMode,
  candidates: PlacementCandidate[],
  bytes: number,
): PlacementCandidate[] {
  const ok = candidates.filter((c) => fits(c, bytes));
  if (mode === 'fill') {
    return ok.sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
  }
  return ok.sort(
    (a, b) => b.headroom - a.headroom || b.priority - a.priority || a.createdAt - b.createdAt,
  );
}

/**
 * Destinos para `n` réplicas nuevas: miembros que caben, sin copia ya (`excludeIds`) y en sistemas
 * de archivos distintos de los que ya tienen copia (`excludeDevices`) y entre sí. Puede devolver
 * menos de `n` (espejo degradado).
 */
export function pickReplicaTargets(
  candidates: PlacementCandidate[],
  bytes: number,
  n: number,
  excludeIds: ReadonlySet<string>,
  excludeDevices: ReadonlySet<number>,
): PlacementCandidate[] {
  const out: PlacementCandidate[] = [];
  const devices = new Set(excludeDevices);
  for (const c of rankForWrite('spread', candidates, bytes)) {
    if (out.length >= n) break;
    if (excludeIds.has(c.id)) continue;
    if (c.device !== null && devices.has(c.device)) continue;
    out.push(c);
    if (c.device !== null) devices.add(c.device);
  }
  return out;
}

/** Sistemas de archivos distintos entre los candidatos (un destino sin st_dev cuenta como uno). */
export function distinctDevices(candidates: { id: string; device: number | null }[]): number {
  const seen = new Set<string>();
  for (const c of candidates) seen.add(c.device === null ? `id:${c.id}` : `dev:${c.device}`);
  return seen.size;
}

/**
 * Espacio útil del pool: la suma, por sistema de archivos, del mayor `headroom` de sus miembros
 * (dos destinos en el mismo disco comparten el espacio libre: no se suman), dividido entre las
 * copias en modo espejo.
 */
export function usableBytes(candidates: PlacementCandidate[], copies: number): number {
  const byDevice = new Map<string, number>();
  for (const c of candidates) {
    const key = c.device === null ? `id:${c.id}` : `dev:${c.device}`;
    const room = Math.max(
      0,
      c.capacityLeft === null ? c.headroom : Math.min(c.headroom, c.capacityLeft),
    );
    byDevice.set(key, Math.max(byDevice.get(key) ?? 0, room));
  }
  let total = 0;
  for (const v of byDevice.values()) total += v;
  return Math.floor(total / Math.max(1, copies));
}

/**
 * Reequilibrio `spread`: mover un blob de `size` de `from` a `to` solo si la diferencia de espacio
 * útil supera `minGap` y tras moverlo el destino sigue teniendo al menos tanto como el origen (sin
 * oscilaciones).
 */
export function shouldRebalance(
  from: PlacementCandidate,
  to: PlacementCandidate,
  size: number,
  minGap: number,
): boolean {
  if (from.id === to.id) return false;
  if (from.device !== null && from.device === to.device) return false;
  const gap = to.headroom - from.headroom;
  return gap > minGap && gap >= 2 * size && fits(to, size);
}
