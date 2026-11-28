// @vitest-environment happy-dom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
vi.mock('../components/ui/ops', () => ({ callOp: vi.fn(async () => ({ targets: [], share: [] })) }));
const { ExportDialog } = await import('../components/workspace/editor/ExportDialog');
afterEach(cleanup);

it('drops the share size when the format switches to the tracks zip, which has no share copy', () => {
  const onExport = vi.fn();
  const view = render(<ExportDialog projectId="p" languages={[]} viewed={null} onExport={onExport} onClose={() => {}} />);
  fireEvent.click(view.getByText('Share (fit size)'));
  fireEvent.click(view.getByText('Tracks (zip)'));
  fireEvent.click(view.getAllByText('Export').at(-1)!);
  expect(onExport).toHaveBeenCalledWith({ format: 'zip', size: 'original' });
});

it('exports one language, a file each, or one file with tracks; a zip is one language and a share copy never has tracks', () => {
  const onExport = vi.fn();
  const view = render(<ExportDialog projectId="p" languages={['en', 'zh']} viewed="zh" onExport={onExport} onClose={() => {}} />);
  const select = view.getByLabelText('Language') as HTMLSelectElement;
  const send = () => { fireEvent.click(view.getAllByText('Export').at(-1)!); return onExport.mock.calls.at(-1)![0]; };
  const offered = () => [...select.options].map((option) => option.value);
  expect(send()).toEqual({ format: 'film', size: 'original', language: 'zh' });
  fireEvent.change(select, { target: { value: 'separate' } });
  expect(send()).toEqual({ format: 'film', size: 'original', versions: 'separate' });
  fireEvent.change(select, { target: { value: 'tracks' } });
  expect(send()).toEqual({ format: 'film', size: 'original', versions: 'tracks' });
  fireEvent.click(view.getByText('Share (fit size)'));
  expect(offered()).toEqual(['en', 'zh', 'separate']);
  expect(send()).toMatchObject({ size: 'share', language: 'zh' });
  fireEvent.click(view.getByText('Tracks (zip)'));
  expect(offered()).toEqual(['en', 'zh']);
  expect(send()).toEqual({ format: 'zip', size: 'original', language: 'zh' });
});
