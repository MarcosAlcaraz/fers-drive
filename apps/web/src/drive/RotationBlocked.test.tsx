import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { createI18n } from '../i18n';
import { RotationBlocked } from './RotationBlocked';

it('enseña cada elemento ilegible, dónde está y qué le pasaría', () => {
  const onAccept = vi.fn();
  render(
    <I18nextProvider i18n={createI18n('es')}>
      <RotationBlocked
        onAccept={onAccept}
        items={[
          {
            id: 'aaaaaaaa-1',
            name: 'Informe.pdf',
            path: ['Proyecto', null],
            folder: false,
            apart: true,
            inside: [],
            rename: null,
          },
          {
            id: 'bbbbbbbb-1',
            name: null,
            path: [],
            folder: true,
            apart: true,
            inside: ['x', 'y'],
            rename: null,
          },
          {
            id: 'cccccccc-1',
            name: null,
            path: ['Proyecto'],
            folder: false,
            apart: false,
            inside: [],
            rename: 'recuperado-cccccccc',
          },
        ]}
      />
    </I18nextProvider>,
  );
  const [file, folder, named] = screen.getAllByTestId('unreadable-item');
  expect(file).toHaveTextContent('Informe.pdf');
  expect(file).toHaveTextContent('En Mi unidad / Proyecto / ?');
  expect(file).toHaveTextContent('Pasa a tu papelera y nadie más');
  expect(folder).toHaveTextContent('Carpeta sin nombre legible (bbbbbbbb)');
  expect(folder).toHaveTextContent('con los 2 elementos que lleva dentro');
  expect(named).toHaveTextContent('Elemento sin nombre legible (cccccccc)');
  expect(named).toHaveTextContent('con el nombre «recuperado-cccccccc»');
  expect(named).toHaveTextContent('puede perderse también el nombre de quien lo envió');
  fireEvent.click(screen.getByTestId('rotation-quarantine'));
  expect(onAccept).toHaveBeenCalledOnce();
});
