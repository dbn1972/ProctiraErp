export interface AreaNode {
  /** Unique identifier for the area */
  id: string;
  /** Display name */
  name: string;
  /** Parent area ID (null for root nodes) */
  parentId: string | null;
  /** Hierarchy level (0-based) */
  level: number;
  /** Child nodes */
  children?: AreaNode[];
  /** Whether this node can be selected */
  selectable?: boolean;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Every user-facing AreaPicker string (PRC-L195). Pass a partial `labels`
 * prop to translate; unset keys fall back to the English defaults.
 */
export interface AreaPickerLabels {
  placeholder: string;
  selectedCount: (count: number) => string;
  expand: (name: string) => string;
  collapse: (name: string) => string;
  select: (name: string) => string;
  deselect: (name: string) => string;
  loadFailed: (name: string) => string;
  retryAria: (name: string) => string;
  retry: string;
  search: string;
  searchPlaceholder: string;
  loading: string;
}

export interface AreaPickerProps {
  /** Flat or nested area data */
  areas: AreaNode[];
  /** Currently selected area IDs */
  selectedIds?: string[];
  /** Callback when selection changes */
  onSelect: (selectedIds: string[], selectedNodes: AreaNode[]) => void;
  /** Allow multiple selection */
  multiple?: boolean;
  /** Maximum depth to display */
  maxDepth?: number;
  /** Placeholder text when nothing is selected (overrides `labels.placeholder`) */
  placeholder?: string;
  /** Translated UI strings; unset keys use the English defaults (PRC-L195). */
  labels?: Partial<AreaPickerLabels>;
  /** Whether the picker is disabled */
  disabled?: boolean;
  /** Loading state */
  loading?: boolean;
  /** Callback to load children lazily */
  onLoadChildren?: (parentId: string) => Promise<AreaNode[]>;
  /** Called when onLoadChildren rejects; the picker also shows an inline alert with retry */
  onLoadError?: (parentId: string, error: unknown) => void;
  /** Accessible label */
  ariaLabel: string;
  /** Additional CSS class name */
  className?: string;
  /** Whether to show search input */
  searchable?: boolean;
}
