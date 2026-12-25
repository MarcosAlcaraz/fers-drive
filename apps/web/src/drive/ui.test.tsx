import { fireEvent, render, screen } from '@testing-library/react';
import { Copy, Pencil } from 'lucide-react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { Menu, Modal, ToastHost } from './ui';

const wrap = (ui: React.ReactNode) => (
  <I18nextProvider i18n={createI18n('es')}>{ui}</I18nextProvider>
);

describe('Menu', () => {
  it('focuses the first item, moves with arrows, skips disabled items and closes with Esc', () => {
    const onClose = vi.fn();
    const rename = vi.fn();
    render(
      wrap(
        <Menu
          label="Acciones"
          anchor={{ x: 10, y: 10 }}
          onClose={onClose}
          entries={[
            { id: 'copy', label: 'Hacer una copia', icon: Copy, onSelect: () => undefined },
            { id: 'share', label: 'Compartir', disabled: true, onSelect: () => undefined },
            { id: 'rename', label: 'Renombrar', icon: Pencil, onSelect: rename },
          ]}
        />,
      ),
    );
    const menu = screen.getByRole('menu', { name: 'Acciones' });
    expect(screen.getByRole('menuitem', { name: 'Hacer una copia' })).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Renombrar' })).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Hacer una copia' })).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'End' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Renombrar' }));
    expect(rename).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    onClose.mockClear();
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('closes when clicking outside', () => {
    const onClose = vi.fn();
    render(
      wrap(
        <>
          <button type="button">fuera</button>
          <Menu
            label="m"
            anchor={{ x: 0, y: 0 }}
            onClose={onClose}
            entries={[{ id: 'a', label: 'A', onSelect: () => undefined }]}
          />
        </>,
      ),
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: 'fuera' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('Modal', () => {
  it('is a labelled modal dialog, traps Tab and closes with Esc', () => {
    const onClose = vi.fn();
    render(
      wrap(
        <Modal title="Renombrar" onClose={onClose} actions={<button type="button">Guardar</button>}>
          <input aria-label="Nombre" />
        </Modal>,
      ),
    );
    const dialog = screen.getByRole('dialog', { name: 'Renombrar' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByLabelText('Nombre')).toHaveFocus();
    screen.getByRole('button', { name: 'Guardar' }).focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Cerrar' })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('ToastHost', () => {
  it('announces toasts and runs Undo', () => {
    const undo = vi.fn();
    const dismiss = vi.fn();
    render(
      wrap(
        <ToastHost toasts={[{ id: 1, message: 'Movido a la papelera', undo }]} dismiss={dismiss} />,
      ),
    );
    expect(screen.getByTestId('toasts')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('status')).toHaveTextContent('Movido a la papelera');
    fireEvent.click(screen.getByRole('button', { name: 'Deshacer' }));
    expect(undo).toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledWith(1);
  });
});
