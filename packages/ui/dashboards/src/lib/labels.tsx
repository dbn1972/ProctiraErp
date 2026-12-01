/**
 * Shared i18n hook for the dashboard widgets (PRC-L195).
 *
 * Every user-facing string the widgets render or announce comes from
 * `DashboardLabels`. Wrap a dashboard in `<DashboardLabelsProvider labels={…}>`
 * to translate them; keys that are not passed fall back to the English
 * defaults below, so existing consumers render exactly as before.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';

export type DashboardPriority = 'high' | 'medium' | 'low';
export type DashboardTimelineStatus = 'upcoming' | 'active' | 'completed' | 'cancelled';

export interface DashboardLabels {
  /** Generic "<subject> loaded" announcement (KPI cards, sections). */
  loaded: (subject: string) => string;
  /** Assertive announcement used when a load fails; receives the loaded message. */
  loadFailed: (loadedMessage: string) => string;
  metricError: string;
  tableLoaded: (title: string, rowCount: number) => string;
  tableError: (title: string) => string;
  tableEmpty: string;
  mapLoaded: (title: string) => string;
  mapError: string;
  mapEmpty: string;
  mapRegion: (title: string) => string;
  radarLoaded: (title: string) => string;
  radarError: string;
  radarEmpty: string;
  tasksLoaded: (title: string, pendingCount: number) => string;
  tasksError: string;
  tasksEmpty: string;
  taskToggle: string;
  taskSaving: string;
  taskUpdateFailed: string;
  taskCompleted: (title: string) => string;
  taskReopened: (title: string) => string;
  taskUpdateFailedAnnouncement: (title: string) => string;
  scheduleTitle: string;
  scheduleLoaded: (title: string, eventCount: number) => string;
  scheduleError: string;
  scheduleEmpty: string;
  scheduleNow: string;
  scheduleNowAria: string;
  scheduleStatusPrefix: string;
  scheduleStatus: (status: DashboardTimelineStatus) => string;
  actionsLoaded: (title: string, itemCount: number) => string;
  actionsHighPriority: (count: number) => string;
  actionsError: string;
  actionsEmpty: string;
  actionItemFallback: string;
  priority: (priority: DashboardPriority) => string;
  priorityBadge: (priority: DashboardPriority) => string;
  greetingHello: string;
  greetingMorning: string;
  greetingAfternoon: string;
  greetingEvening: string;
  welcomeBack: (brandName: string) => string;
  dashboardReady: string;
}

const PRIORITY_TEXT: Record<DashboardPriority, string> = {
  high: 'High priority',
  medium: 'Medium priority',
  low: 'Low priority',
};

const STATUS_TEXT: Record<DashboardTimelineStatus, string> = {
  upcoming: 'upcoming',
  active: 'in progress',
  completed: 'completed',
  cancelled: 'cancelled',
};

/** English defaults for every dashboard widget string (PRC-L195). */
export const DEFAULT_DASHBOARD_LABELS: DashboardLabels = {
  loaded: (subject) => `${subject} loaded`,
  loadFailed: (loaded) =>
    loaded.endsWith(' loaded')
      ? `${loaded.slice(0, -' loaded'.length)} failed to load`
      : `${loaded} failed to load`,
  metricError: 'Unable to load this metric.',
  tableLoaded: (title, count) => `${title} loaded: ${count} ${count === 1 ? 'row' : 'rows'}`,
  tableError: (title) => `Unable to load ${title.toLowerCase()}.`,
  tableEmpty: 'No data available',
  mapLoaded: (title) => `${title} map loaded`,
  mapError: 'Unable to load the regional map.',
  mapEmpty: 'No regions to display',
  mapRegion: (title) => `${title} — placeholder map. Region list available below.`,
  radarLoaded: (title) => `${title} radar loaded`,
  radarError: 'Unable to load the comparison radar.',
  radarEmpty: 'No comparison data available',
  tasksLoaded: (title, count) =>
    count === 1 ? `${title} loaded: 1 pending task` : `${title} loaded: ${count} pending tasks`,
  tasksError: 'Unable to load tasks.',
  tasksEmpty: 'No pending tasks',
  taskToggle: 'Toggle task',
  taskSaving: 'Saving…',
  taskUpdateFailed: 'Could not update task. Try again.',
  taskCompleted: (title) => `Task completed: ${title}`,
  taskReopened: (title) => `Task reopened: ${title}`,
  taskUpdateFailedAnnouncement: (title) => `Could not update task: ${title}`,
  scheduleTitle: 'Schedule',
  scheduleLoaded: (title, count) => `${title} loaded: ${count} ${count === 1 ? 'event' : 'events'}`,
  scheduleError: 'Unable to load schedule.',
  scheduleEmpty: 'No scheduled events',
  scheduleNow: 'Now',
  scheduleNowAria: 'Current time',
  scheduleStatusPrefix: 'Status: ',
  scheduleStatus: (status) => STATUS_TEXT[status],
  actionsLoaded: (title, count) =>
    count === 1 ? `${title} loaded: 1 action item` : `${title} loaded: ${count} action items`,
  actionsHighPriority: (count) =>
    count === 1
      ? '1 high-priority action item requires attention'
      : `${count} high-priority action items require attention`,
  actionsError: 'Unable to load action items.',
  actionsEmpty: "You're all caught up",
  actionItemFallback: 'action item',
  priority: (priority) => PRIORITY_TEXT[priority],
  priorityBadge: (priority) => priority,
  greetingHello: 'Hello',
  greetingMorning: 'Good morning',
  greetingAfternoon: 'Good afternoon',
  greetingEvening: 'Good evening',
  welcomeBack: (brandName) => `Welcome back to ${brandName}.`,
  dashboardReady: 'Dashboard ready',
};

const DashboardLabelsContext = createContext<DashboardLabels>(DEFAULT_DASHBOARD_LABELS);

export interface DashboardLabelsProviderProps {
  /** Translated strings; unset keys use the English defaults. */
  labels?: Partial<DashboardLabels>;
  children: ReactNode;
}

/** Supplies translated strings to every dashboard widget below it. */
export function DashboardLabelsProvider({ labels, children }: DashboardLabelsProviderProps) {
  const parent = useContext(DashboardLabelsContext);
  const value = useMemo(() => ({ ...parent, ...labels }), [parent, labels]);
  return (
    <DashboardLabelsContext.Provider value={value}>{children}</DashboardLabelsContext.Provider>
  );
}

/** Returns the active dashboard strings (English defaults outside a provider). */
export function useDashboardLabels(): DashboardLabels {
  return useContext(DashboardLabelsContext);
}
