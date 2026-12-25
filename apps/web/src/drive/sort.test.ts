import { describe, expect, it } from 'vitest';
import { nextSort, sortItems } from './sort';

const items = [
  { id: '1', type: 'file' as const, name: 'b10.txt', modified: '2026-01-03T00:00:00Z', size: 50 },
  { id: '2', type: 'folder' as const, name: 'Zeta', modified: '2026-01-01T00:00:00Z', size: 0 },
  { id: '3', type: 'file' as const, name: 'b9.txt', modified: '2026-01-05T00:00:00Z', size: 10 },
  { id: '4', type: 'folder' as const, name: 'álbum', modified: '2026-01-04T00:00:00Z', size: 0 },
  { id: '5', type: 'file' as const, name: 'A.txt', modified: '2026-01-02T00:00:00Z', size: 99 },
];
const names = (list: typeof items) => list.map((i) => i.name);

describe('sortItems', () => {
  it('puts folders first and compares names naturally, ignoring case and accents', () => {
    expect(names(sortItems(items, { key: 'name', dir: 'asc' }, 'es'))).toEqual([
      'álbum',
      'Zeta',
      'A.txt',
      'b9.txt',
      'b10.txt',
    ]);
  });

  it('keeps folders first when descending', () => {
    expect(names(sortItems(items, { key: 'name', dir: 'desc' }, 'es'))).toEqual([
      'Zeta',
      'álbum',
      'b10.txt',
      'b9.txt',
      'A.txt',
    ]);
  });

  it('sorts by modified date and by size (folders by name)', () => {
    expect(names(sortItems(items, { key: 'modified', dir: 'desc' }, 'es'))).toEqual([
      'álbum',
      'Zeta',
      'b9.txt',
      'b10.txt',
      'A.txt',
    ]);
    expect(names(sortItems(items, { key: 'size', dir: 'asc' }, 'es'))).toEqual([
      'álbum',
      'Zeta',
      'b9.txt',
      'b10.txt',
      'A.txt',
    ]);
  });

  it('nextSort toggles the direction or picks the natural one', () => {
    expect(nextSort({ key: 'name', dir: 'asc' }, 'name')).toEqual({ key: 'name', dir: 'desc' });
    expect(nextSort({ key: 'name', dir: 'asc' }, 'modified')).toEqual({
      key: 'modified',
      dir: 'desc',
    });
  });
});
