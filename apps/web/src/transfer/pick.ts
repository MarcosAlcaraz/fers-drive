/**
 * Archivos elegidos para subir (botón, carpeta con `webkitdirectory` o arrastrar) y plan de subida:
 * crea (o reutiliza) la jerarquía de carpetas y detecta nombres duplicados con los nombres
 * descifrados en el navegador.
 */
import type { SyncNode } from '@fers-drive/shared';
import type { DriveStore } from '../drive/store';
import { type UploadFile, type UploadRequest, keepBothName } from './uploader';

export interface PickedFile {
  file: UploadFile;
  /** Carpetas desde el destino hasta el archivo (vacío si va directo). */
  dirs: string[];
}

/** Desde un `<input type=file>` (con `webkitdirectory`, `webkitRelativePath` trae la ruta). */
export function filesFromInput(list: FileList | File[]): PickedFile[] {
  return [...list].map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
    const parts = rel.split('/').filter(Boolean);
    return { file, dirs: parts.length > 1 ? parts.slice(0, -1) : [] };
  });
}

type Entry = FileSystemEntry;

function readAll(reader: FileSystemDirectoryReader): Promise<Entry[]> {
  return new Promise((resolve, reject) => {
    const out: Entry[] = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) resolve(out);
        else {
          out.push(...batch);
          next();
        }
      }, reject);
    next();
  });
}

/** Archivos (y carpetas, recorridas) soltados sobre la lista. */
export async function filesFromDataTransfer(dt: DataTransfer): Promise<PickedFile[]> {
  const entries: Entry[] = [];
  const loose: File[] = [];
  for (const item of [...dt.items]) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry) entries.push(entry);
    else {
      const f = item.getAsFile();
      if (f) loose.push(f);
    }
  }
  const out: PickedFile[] = loose.map((file) => ({ file, dirs: [] }));
  const visit = async (entry: Entry, dirs: string[], depth: number): Promise<void> => {
    if (depth > 64) return;
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      );
      out.push({ file, dirs });
    } else if (entry.isDirectory) {
      const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
      for (const child of children) await visit(child, [...dirs, entry.name], depth + 1);
    }
  };
  for (const entry of entries) await visit(entry, [], 0);
  return out;
}

export interface PlannedFile {
  file: UploadFile;
  parentId: string;
  name: string;
  /** Nodo con el mismo nombre en esa carpeta (conflicto), si lo hay. */
  existing: SyncNode | null;
}

/**
 * Crea las carpetas que falten (si ya existe una carpeta con ese nombre, se usa) y devuelve cada
 * archivo con su carpeta destino y el posible duplicado.
 */
export async function planUploads(
  store: DriveStore,
  parentId: string,
  picked: PickedFile[],
): Promise<PlannedFile[]> {
  const folders = new Map<string, string>([['', parentId]]);
  const out: PlannedFile[] = [];
  for (const p of picked) {
    let current = parentId;
    let key = '';
    for (const dir of p.dirs) {
      key = `${key}/${dir}`;
      let id = folders.get(key);
      if (!id) {
        const existing = (await store.childNames(current)).get(dir);
        id =
          existing && existing.type === 'folder'
            ? existing.id
            : (await store.createFolderQuick(current, dir)).id;
        folders.set(key, id);
      }
      current = id;
    }
    const existing = (await store.childNames(current)).get(p.file.name) ?? null;
    out.push({ file: p.file, parentId: current, name: p.file.name, existing });
  }
  return out;
}

export type DuplicateChoice = 'replace' | 'keep';

/**
 * Convierte el plan en peticiones de subida según la decisión de cada duplicado. Reemplazar una
 * carpeta no tiene sentido: se conservan ambos.
 */
export async function resolvePlan(
  store: DriveStore,
  plan: PlannedFile[],
  choices: Map<PlannedFile, DuplicateChoice>,
): Promise<UploadRequest[]> {
  const taken = new Map<string, Set<string>>();
  const namesIn = async (parentId: string) => {
    let set = taken.get(parentId);
    if (!set) {
      set = new Set((await store.childNames(parentId)).keys());
      taken.set(parentId, set);
    }
    return set;
  };
  const out: UploadRequest[] = [];
  for (const p of plan) {
    const names = await namesIn(p.parentId);
    const choice = p.existing ? (choices.get(p) ?? 'replace') : null;
    if (
      p.existing &&
      choice === 'replace' &&
      p.existing.type === 'file' &&
      // Sin aceptar, su NK es del remitente: nunca una versión nueva (A1).
      !store.isPendingReceived(p.existing.id)
    ) {
      out.push({ file: p.file, target: { kind: 'version', nodeId: p.existing.id } });
      continue;
    }
    const name = p.existing || names.has(p.name) ? keepBothName(p.name, names) : p.name;
    names.add(name);
    out.push({ file: p.file, target: { kind: 'new', parentId: p.parentId, name } });
  }
  return out;
}
