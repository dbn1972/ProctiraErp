'use client';

import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  flexRender,
  type SortingState as TanStackSortingState,
  type ColumnFiltersState,
  type PaginationState as TanStackPaginationState,
  type ColumnDef,
} from '@tanstack/react-table';
import React, { useState, useMemo, useCallback, useId } from 'react';

import type { DataGridLabels, DataGridProps } from './types';

/** English defaults for every DataGrid string (PRC-L195). */
export const DEFAULT_DATA_GRID_LABELS: DataGridLabels = {
  toolbar: 'Data grid controls',
  filterPlaceholder: (header) => `Filter ${header}...`,
  filterAria: (header) => `Filter by ${header}`,
  exportAria: 'Export data to Excel',
  exportButton: 'Export to Excel',
  scrollableSuffix: '(scrollable)',
  sortBy: (header) => `Sort by ${header}`,
  sortedAscending: (header) => `${header}, sorted ascending. Click to sort descending.`,
  sortedDescending: (header) => `${header}, sorted descending. Click to clear sort.`,
  loading: 'Loading data...',
  error: 'Could not load data.',
  retry: 'Retry',
  empty: 'No data available',
  pagination: 'Table pagination',
  pageOf: (page, pageCount) => `Page ${page} of ${pageCount}`,
  totalRows: (count) => ` (${count} total rows)`,
  firstPage: 'Go to first page',
  previousPage: 'Go to previous page',
  nextPage: 'Go to next page',
  lastPage: 'Go to last page',
  rowsPerPage: 'Rows per page:',
  rowsPerPageAria: 'Select number of rows per page',
};

/**
 * DataGrid component with sorting, filtering, pagination, and Excel export.
 * Built on TanStack Table. Meets WCAG 2.1 Level AA accessibility standards.
 *
 * @example
 * ```tsx
 * <DataGrid
 *   data={students}
 *   columns={[{ id: 'name', header: 'Name', accessorKey: 'name' }]}
 *   enableSorting
 *   enablePagination
 *   ariaLabel="Student records"
 * />
 * ```
 */
export function DataGrid<TData>({
  data,
  columns,
  enableSorting = true,
  enableFiltering = false,
  enablePagination = true,
  pageSizeOptions = [10, 25, 50, 100],
  defaultPageSize = 10,
  enableExport = false,
  exportOptions = {},
  onSortingChange,
  onFilterChange,
  onPaginationChange,
  onExport,
  totalRows,
  loading = false,
  error,
  errorMessage,
  onRetry,
  ariaLabel,
  labels: labelOverrides,
  className = '',
}: DataGridProps<TData>) {
  const t = useMemo(() => ({ ...DEFAULT_DATA_GRID_LABELS, ...labelOverrides }), [labelOverrides]);
  // Unique per instance so two grids on a page never share ids (label/for).
  const idPrefix = useId();
  const pageSizeSelectId = `${idPrefix}-page-size`;
  const filterInputId = (columnId: string) => `${idPrefix}-filter-${columnId}`;
  const [sorting, setSorting] = useState<TanStackSortingState>([]);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [pagination, setPagination] = useState<TanStackPaginationState>({
    pageIndex: 0,
    pageSize: defaultPageSize,
  });

  const tanstackColumns: ColumnDef<TData, unknown>[] = useMemo(
    () =>
      columns.map((col) => {
        const colDef: ColumnDef<TData, unknown> = {
          id: col.id,
          header: col.header,
          accessorKey: col.accessorKey,
          accessorFn: col.accessorFn,
          enableSorting: col.enableSorting ?? enableSorting,
          enableColumnFilter: col.enableFiltering ?? enableFiltering,
        };
        if (col.cell) {
          colDef.cell = (info: { getValue: () => unknown; row: { original: TData } }) =>
            col.cell!(info);
        }
        return colDef;
      }),
    [columns, enableSorting, enableFiltering],
  );

  // Callbacks fire from the event handler, never inside a setState updater:
  // updaters must be pure (StrictMode double-invokes them), so calling the
  // consumer there duplicated sort/filter/page callbacks and fetches.
  const handleSortingChange = useCallback(
    (updater: TanStackSortingState | ((prev: TanStackSortingState) => TanStackSortingState)) => {
      const next = typeof updater === 'function' ? updater(sorting) : updater;
      setSorting(next);
      onSortingChange?.(next.map((s) => ({ id: s.id, desc: s.desc })));
    },
    [sorting, onSortingChange],
  );

  const handleFilterChange = useCallback(
    (updater: ColumnFiltersState | ((prev: ColumnFiltersState) => ColumnFiltersState)) => {
      const next = typeof updater === 'function' ? updater(columnFilters) : updater;
      setColumnFilters(next);
      onFilterChange?.(next.map((f) => ({ id: f.id, value: String(f.value) })));
    },
    [columnFilters, onFilterChange],
  );

  const handlePaginationChange = useCallback(
    (
      updater:
        TanStackPaginationState | ((prev: TanStackPaginationState) => TanStackPaginationState),
    ) => {
      const next = typeof updater === 'function' ? updater(pagination) : updater;
      setPagination(next);
      onPaginationChange?.({ pageIndex: next.pageIndex, pageSize: next.pageSize });
    },
    [pagination, onPaginationChange],
  );

  const table = useReactTable({
    data,
    columns: tanstackColumns,
    state: {
      sorting,
      columnFilters,
      pagination,
    },
    onSortingChange: handleSortingChange,
    onColumnFiltersChange: handleFilterChange,
    onPaginationChange: handlePaginationChange,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: enableSorting ? getSortedRowModel() : undefined,
    getFilteredRowModel: enableFiltering ? getFilteredRowModel() : undefined,
    getPaginationRowModel: enablePagination ? getPaginationRowModel() : undefined,
    // Server-side mode: `data` is one page, so sorting/filtering must be done
    // by the server (via onSortingChange/onFilterChange), not on that page.
    manualPagination: totalRows !== undefined,
    manualSorting: totalRows !== undefined,
    manualFiltering: totalRows !== undefined,
    pageCount: totalRows !== undefined ? Math.ceil(totalRows / pagination.pageSize) : undefined,
  });

  const handleExport = useCallback(() => {
    if (onExport) {
      // Client mode: export every filtered + sorted row (all pages), matching
      // what the user sees. Server mode: `data` is only the current page, so
      // callers must run a server export with the current sort/filter state
      // (and audit it there).
      const rowsToExport =
        totalRows !== undefined
          ? data
          : table.getPrePaginationRowModel().rows.map((row) => row.original);
      onExport(rowsToExport, {
        filename: exportOptions.filename ?? 'export',
        sheetName: exportOptions.sheetName ?? 'Sheet1',
        includeHeaders: exportOptions.includeHeaders ?? true,
      });
    }
  }, [data, exportOptions, onExport, table, totalRows]);

  const getSortAriaLabel = (columnId: string, isSorted: false | 'asc' | 'desc') => {
    if (!isSorted) return t.sortBy(columnId);
    // Keep the column name so the control is identifiable once sorted.
    return isSorted === 'asc' ? t.sortedAscending(columnId) : t.sortedDescending(columnId);
  };

  return (
    <div className={`proctira-data-grid ${className}`} role="region" aria-label={ariaLabel}>
      {/* Toolbar */}
      {(enableExport || enableFiltering) && (
        <div className="proctira-data-grid__toolbar" role="toolbar" aria-label={t.toolbar}>
          {enableFiltering && (
            <div className="proctira-data-grid__filters">
              {table
                .getAllColumns()
                .filter((col) => col.getCanFilter())
                .map((column) => (
                  <div key={column.id} className="proctira-data-grid__filter-field">
                    <label
                      htmlFor={filterInputId(column.id)}
                      className="proctira-data-grid__filter-label"
                    >
                      {String(column.columnDef.header)}
                    </label>
                    <input
                      id={filterInputId(column.id)}
                      type="text"
                      value={(column.getFilterValue() as string) ?? ''}
                      onChange={(e) => column.setFilterValue(e.target.value || undefined)}
                      placeholder={t.filterPlaceholder(String(column.columnDef.header))}
                      className="proctira-data-grid__filter-input"
                      aria-label={t.filterAria(String(column.columnDef.header))}
                    />
                  </div>
                ))}
            </div>
          )}
          {enableExport && (
            <button
              type="button"
              onClick={handleExport}
              className="proctira-data-grid__export-btn"
              aria-label={t.exportAria}
            >
              {t.exportButton}
            </button>
          )}
        </div>
      )}

      {/* Table */}
      {/* Focusable so keyboard users can scroll a horizontally overflowing table. */}
      <div
        className="proctira-data-grid__table-container"
        role="group"
        aria-label={`${ariaLabel} ${t.scrollableSuffix}`}
        tabIndex={0}
      >
        <table
          className="proctira-data-grid__table"
          aria-label={ariaLabel}
          aria-busy={loading}
          aria-rowcount={totalRows ?? data.length}
        >
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const isSorted = header.column.getIsSorted();
                  const canSort = header.column.getCanSort();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={
                        isSorted === 'asc'
                          ? 'ascending'
                          : isSorted === 'desc'
                            ? 'descending'
                            : 'none'
                      }
                      className="proctira-data-grid__th"
                    >
                      {canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="proctira-data-grid__sort-btn"
                          aria-label={getSortAriaLabel(
                            String(header.column.columnDef.header),
                            isSorted,
                          )}
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          <span className="proctira-data-grid__sort-indicator" aria-hidden="true">
                            {isSorted === 'asc' ? ' ▲' : isSorted === 'desc' ? ' ▼' : ' ⇅'}
                          </span>
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="proctira-data-grid__loading"
                  aria-live="polite"
                >
                  {t.loading}
                </td>
              </tr>
            ) : error ? (
              <tr>
                <td colSpan={columns.length} className="proctira-data-grid__error">
                  <div role="alert" data-testid="data-grid-error">
                    <span>{errorMessage ?? t.error}</span>
                    {onRetry && (
                      <>
                        {' '}
                        <button
                          type="button"
                          onClick={onRetry}
                          className="proctira-data-grid__retry-btn"
                        >
                          {t.retry}
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ) : table.getRowModel().rows.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="proctira-data-grid__empty"
                  aria-live="polite"
                >
                  {t.empty}
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => (
                <tr key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="proctira-data-grid__td">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {enablePagination && (
        <nav className="proctira-data-grid__pagination" aria-label={t.pagination} role="navigation">
          <div className="proctira-data-grid__pagination-info" aria-live="polite">
            {t.pageOf(table.getState().pagination.pageIndex + 1, table.getPageCount())}
            {totalRows !== undefined && t.totalRows(totalRows)}
          </div>
          <div className="proctira-data-grid__pagination-controls">
            <button
              type="button"
              onClick={() => table.setPageIndex(0)}
              disabled={!table.getCanPreviousPage()}
              aria-label={t.firstPage}
              className="proctira-data-grid__page-btn"
            >
              ⟨⟨
            </button>
            <button
              type="button"
              onClick={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
              aria-label={t.previousPage}
              className="proctira-data-grid__page-btn"
            >
              ⟨
            </button>
            <button
              type="button"
              onClick={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
              aria-label={t.nextPage}
              className="proctira-data-grid__page-btn"
            >
              ⟩
            </button>
            <button
              type="button"
              onClick={() => table.setPageIndex(table.getPageCount() - 1)}
              disabled={!table.getCanNextPage()}
              aria-label={t.lastPage}
              className="proctira-data-grid__page-btn"
            >
              ⟩⟩
            </button>
          </div>
          <div className="proctira-data-grid__page-size">
            <label htmlFor={pageSizeSelectId}>{t.rowsPerPage}</label>
            <select
              id={pageSizeSelectId}
              value={pagination.pageSize}
              onChange={(e) => table.setPageSize(Number(e.target.value))}
              aria-label={t.rowsPerPageAria}
              className="proctira-data-grid__page-size-select"
            >
              {pageSizeOptions.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </div>
        </nav>
      )}
    </div>
  );
}
