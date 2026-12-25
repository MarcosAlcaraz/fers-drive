import { useEffect, useSyncExternalStore } from 'react';
import { FileIcon } from '../drive/icons';
import type { FileKind } from '../drive/fileTypes';
import type { DerivativeKind } from '../crypto/protocol';
import type { ThumbnailService } from './thumbs';

/**
 * Miniatura de un archivo (change 13). Se pide al montarse: la lista virtualizada solo monta lo
 * visible, así que la carga es perezosa. Mientras tanto, o si no hay, el icono del tipo.
 */
export function Thumb({
  thumbs,
  id,
  kind,
  size = 64,
  className = 'fd-thumb',
  derivative = 'thumb',
}: {
  thumbs: ThumbnailService;
  id: string;
  kind: FileKind;
  size?: number;
  className?: string;
  /** Miniatura (256 px) o vista previa (1024 px). */
  derivative?: DerivativeKind;
}) {
  const url = useSyncExternalStore(
    (fn) => thumbs.subscribe(fn),
    () => thumbs.peek(id, derivative),
  );
  useEffect(() => {
    if (url === undefined) void thumbs.load(id, derivative);
  }, [thumbs, id, url, derivative]);
  if (!url) return <FileIcon kind={kind} size={size} />;
  return (
    <img
      className={className}
      src={url}
      alt=""
      decoding="async"
      draggable={false}
      data-testid="thumb"
    />
  );
}
