import {
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideoCamera,
  Folder,
  Presentation,
  type LucideIcon,
} from 'lucide-react';
import type { FileKind } from './fileTypes';

/** Iconos de licencia abierta (Lucide, ISC) con color por tipo vía CSS (`data-kind`). */
const ICONS: Record<FileKind, LucideIcon> = {
  folder: Folder,
  image: FileImage,
  video: FileVideoCamera,
  audio: FileMusic,
  pdf: FileText,
  document: FileText,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  archive: FileArchive,
  code: FileCode,
  text: FileType,
  generic: File,
};

export function FileIcon({ kind, size = 20 }: { kind: FileKind; size?: number }) {
  const Icon = ICONS[kind];
  return (
    <span className="fd-file-icon" data-kind={kind} aria-hidden="true">
      <Icon size={size} strokeWidth={1.75} fill={kind === 'folder' ? 'currentColor' : 'none'} />
    </span>
  );
}

/** Logo por defecto (carpeta con candado), con el color de marca de la instancia. */
export function BrandLogo({ size = 32 }: { size?: number }) {
  return (
    <svg
      className="fd-logo"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="64" height="64" rx="14" className="fd-logo__bg" />
      <path
        d="M14 22a4 4 0 0 1 4-4h10l4 5h14a4 4 0 0 1 4 4v17a4 4 0 0 1-4 4H18a4 4 0 0 1-4-4z"
        className="fd-logo__fg"
      />
      <path
        d="M32 29.5a5.5 5.5 0 0 0-5.5 5.5v2H25v8h14v-8h-1.5v-2a5.5 5.5 0 0 0-5.5-5.5zm0 3a2.5 2.5 0 0 1 2.5 2.5v2h-5v-2a2.5 2.5 0 0 1 2.5-2.5z"
        className="fd-logo__bg"
      />
    </svg>
  );
}

export type EmptyKind = 'folder' | 'recent' | 'starred' | 'shared' | 'trash' | 'search';

/** Ilustraciones propias de los estados vacíos (SVG sencillo con los tonos de marca). */
export function EmptyIllustration({ kind }: { kind: EmptyKind }) {
  return (
    <svg
      className="fd-empty__art"
      width="200"
      height="140"
      viewBox="0 0 200 140"
      aria-hidden="true"
      focusable="false"
    >
      <ellipse cx="100" cy="124" rx="78" ry="10" className="fd-art__shadow" />
      {kind === 'trash' ? (
        <g>
          <rect x="66" y="40" width="68" height="80" rx="8" className="fd-art__soft" />
          <rect x="58" y="30" width="84" height="12" rx="6" className="fd-art__strong" />
          <rect x="88" y="22" width="24" height="10" rx="4" className="fd-art__strong" />
          <path d="M84 56v50M100 56v50M116 56v50" className="fd-art__line" />
        </g>
      ) : kind === 'starred' ? (
        <path
          d="M100 22l20 40 44 6-32 31 8 43-40-21-40 21 8-43-32-31 44-6z"
          className="fd-art__soft fd-art__outline"
        />
      ) : kind === 'recent' ? (
        <g>
          <circle cx="100" cy="70" r="48" className="fd-art__soft fd-art__outline" />
          <path d="M100 40v32l22 14" className="fd-art__line fd-art__line--thick" />
        </g>
      ) : kind === 'shared' ? (
        <g>
          <circle cx="78" cy="56" r="20" className="fd-art__soft fd-art__outline" />
          <circle cx="126" cy="62" r="16" className="fd-art__soft fd-art__outline" />
          <path d="M40 116c4-26 20-38 38-38s34 12 38 38z" className="fd-art__strong" />
          <path d="M104 116c4-20 12-32 22-32s22 12 26 32z" className="fd-art__soft" />
        </g>
      ) : kind === 'search' ? (
        <g>
          <circle cx="90" cy="64" r="34" className="fd-art__soft fd-art__outline" />
          <path d="M114 88l30 30" className="fd-art__line fd-art__line--thick" />
        </g>
      ) : (
        <g>
          <path
            d="M40 40a8 8 0 0 1 8-8h32l10 12h62a8 8 0 0 1 8 8v60a8 8 0 0 1-8 8H48a8 8 0 0 1-8-8z"
            className="fd-art__soft fd-art__outline"
          />
          <path d="M100 66v32M84 82l16-16 16 16" className="fd-art__line fd-art__line--thick" />
        </g>
      )}
    </svg>
  );
}
