import { describe, expect, it } from 'vitest';
import { isTextField, shortcutFor } from './shortcuts';

const list = { inField: false, listFocused: true };
const elsewhere = { inField: false, listFocused: false };

describe('shortcutFor', () => {
  it('maps the documented keys', () => {
    expect(shortcutFor({ key: 'F2' }, list)).toEqual({ action: 'rename' });
    expect(shortcutFor({ key: 'Delete' }, list)).toEqual({ action: 'trash' });
    expect(shortcutFor({ key: 'Escape' }, list)).toEqual({ action: 'clear' });
    expect(shortcutFor({ key: '/' }, list)).toEqual({ action: 'search' });
    expect(shortcutFor({ key: '?', shiftKey: true }, list)).toEqual({ action: 'help' });
    expect(shortcutFor({ key: 'a', ctrlKey: true }, list)).toEqual({ action: 'selectAll' });
    expect(shortcutFor({ key: 'a', metaKey: true }, elsewhere)).toEqual({ action: 'selectAll' });
    expect(shortcutFor({ key: 'F10', shiftKey: true }, list)).toEqual({ action: 'menu' });
    expect(shortcutFor({ key: 'ContextMenu' }, list)).toEqual({ action: 'menu' });
    expect(shortcutFor({ key: 'ArrowUp', altKey: true }, list)).toEqual({ action: 'parent' });
    expect(shortcutFor({ key: 'N', shiftKey: true }, list)).toEqual({ action: 'newFolder' });
  });

  it('arrows, Enter and Space only act on the list', () => {
    expect(shortcutFor({ key: 'ArrowDown', shiftKey: true }, list)).toEqual({
      action: 'nav',
      key: 'ArrowDown',
      range: true,
      toggle: false,
    });
    expect(shortcutFor({ key: 'Enter' }, list)).toEqual({ action: 'open' });
    expect(shortcutFor({ key: ' ' }, list)).toEqual({ action: 'toggle' });
    expect(shortcutFor({ key: 'ArrowDown' }, elsewhere)).toBeNull();
    expect(shortcutFor({ key: 'Enter' }, elsewhere)).toBeNull();
  });

  it('never fires while typing', () => {
    const typing = { inField: true, listFocused: false };
    for (const key of ['Delete', 'F2', '/', '?', 'a', 'Escape'])
      expect(shortcutFor({ key, ctrlKey: key === 'a' }, typing)).toBeNull();
  });
});

describe('isTextField', () => {
  it('detects editable fields', () => {
    const text = document.createElement('input');
    const box = document.createElement('input');
    box.type = 'checkbox';
    expect(isTextField(text)).toBe(true);
    expect(isTextField(box)).toBe(false);
    expect(isTextField(document.createElement('textarea'))).toBe(true);
    expect(isTextField(document.createElement('button'))).toBe(false);
    expect(isTextField(null)).toBe(false);
  });
});
