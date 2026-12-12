/**
 * PRC-L038 / PRC-L424 (topic 17, owner-approved 2026-10-27: "Hide
 * demo/placeholder surfaces behind flags off by default"): the field-mapping
 * demo, the placeholder GIS map viewer, their entry links and the "Currently
 * unavailable" KPI placeholders appear only when WEB_DEMO_SURFACES=true.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notFound = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});
vi.mock('next/navigation', () => ({ notFound: () => notFound() }));

vi.mock('@/lib/api/data-warehouse', () => ({
  listIndicators: vi.fn(async () => ({ indicators: [], source: 'gateway' })),
  listImportJobs: vi.fn(async () => ({ jobs: [], source: 'gateway' })),
  listGeoFeatures: vi.fn(async () => ({ features: [], source: 'gateway' })),
}));

// Client form; its own tests cover it.
vi.mock('./field-mapping/field-mapping-form', () => ({
  FieldMappingForm: () => <div data-testid="field-mapping-form-stub" />,
}));
vi.mock('./import/import-source-forms', () => ({
  ImportSourceForms: () => <div data-testid="import-source-forms-stub" />,
}));

import FieldMappingPage from './field-mapping/page';
import ImportPage from './import/page';
import MapPage from './map/page';
import DataWarehousePage from './page';

beforeEach(() => {
  notFound.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('data-warehouse demo surfaces, flag off (default)', () => {
  beforeEach(() => {
    vi.stubEnv('WEB_DEMO_SURFACES', '');
  });

  it('field mapping is a 404', () => {
    expect(() => FieldMappingPage()).toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('the warehouse page shows no field-mapping link and no placeholder KPIs', async () => {
    render(await DataWarehousePage());
    expect(screen.getByText('Indicators tracked')).toBeInTheDocument();
    expect(screen.queryByText('Records synced')).not.toBeInTheDocument();
    expect(screen.queryByText('Pipelines healthy')).not.toBeInTheDocument();
    expect(screen.queryByText('Last sync')).not.toBeInTheDocument();
    expect(screen.queryByText('Currently unavailable')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Field mapping' })).not.toBeInTheDocument();
  });

  it('the import page does not link to the mapping demo', async () => {
    render(await ImportPage());
    expect(screen.queryByRole('link', { name: 'Continue to mapping' })).not.toBeInTheDocument();
  });

  it('the GIS map viewer is a 404 and the warehouse page does not link to it (PRC-L424)', async () => {
    await expect(MapPage()).rejects.toThrow('NEXT_NOT_FOUND');
    render(await DataWarehousePage());
    expect(screen.queryByRole('link', { name: 'Open GIS map' })).not.toBeInTheDocument();
  });
});

describe('data-warehouse demo surfaces, WEB_DEMO_SURFACES=true', () => {
  beforeEach(() => {
    vi.stubEnv('WEB_DEMO_SURFACES', 'true');
  });

  it('field mapping renders', () => {
    render(FieldMappingPage());
    expect(screen.getByRole('heading', { name: 'Field mapping' })).toBeInTheDocument();
    expect(notFound).not.toHaveBeenCalled();
  });

  it('the warehouse page shows the demo link and KPI placeholders', async () => {
    render(await DataWarehousePage());
    expect(screen.getByText('Records synced')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Field mapping' })).toHaveAttribute(
      'href',
      '/data-warehouse/field-mapping',
    );
  });

  it('the import page links to the mapping demo', async () => {
    render(await ImportPage());
    expect(screen.getByRole('link', { name: 'Continue to mapping' })).toBeInTheDocument();
  });

  it('the GIS map viewer renders and is linked (PRC-L424)', async () => {
    render(await MapPage());
    expect(screen.getByRole('heading', { name: 'GIS map viewer' })).toBeInTheDocument();
    cleanup();
    render(await DataWarehousePage());
    expect(screen.getByRole('link', { name: 'Open GIS map' })).toHaveAttribute(
      'href',
      '/data-warehouse/map',
    );
  });
});
