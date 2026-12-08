/**
 * PRC-L195 — dashboard widgets read every string from DashboardLabelsProvider;
 * outside a provider they keep the English defaults.
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import {
  ActionItemList,
  DashboardLabelsProvider,
  DataTableCard,
  KpiCard,
  MapDrillDown,
  RadarComparison,
  TaskChecklist,
  TimelineSchedule,
  WelcomeBanner,
  greetingForHour,
  type DashboardLabels,
} from './index';

const FR: Partial<DashboardLabels> = {
  metricError: 'Impossible de charger cet indicateur.',
  tableError: (title) => `Impossible de charger ${title}.`,
  mapEmpty: 'Aucune région',
  radarError: 'Impossible de charger le radar.',
  tasksEmpty: 'Aucune tâche',
  scheduleEmpty: 'Aucun événement',
  scheduleStatus: (s) => (s === 'active' ? 'en cours' : s),
  actionsEmpty: 'Rien à faire',
  priority: (p) => (p === 'high' ? 'Priorité haute' : 'Priorité'),
  priorityBadge: (p) => (p === 'high' ? 'haute' : p),
  greetingMorning: 'Bonjour',
  welcomeBack: (brand) => `Bon retour sur ${brand}.`,
};

describe('dashboard labels (PRC-L195)', () => {
  it('translates error, empty, status, priority and greeting strings', () => {
    render(
      <DashboardLabelsProvider labels={FR}>
        <KpiCard label="Élèves" value={1} error={new Error('x')} />
        <DataTableCard title="Régions" columns={[]} rows={[]} error={new Error('x')} />
        <MapDrillDown title="Carte" regions={[]} />
        <RadarComparison title="Radar" axes={[]} series={[]} error={new Error('x')} />
        <TaskChecklist title="Tâches" tasks={[]} />
        <TimelineSchedule
          title="Agenda"
          items={[{ id: 'e1', time: '09:00', title: 'Cours', status: 'active' }]}
        />
        <TimelineSchedule title="Vide" items={[]} />
        <ActionItemList title="Actions" items={[]} />
        <ActionItemList
          title="Urgent"
          items={[{ id: 'a1', title: 'Valider', priority: 'high', href: '/x' }]}
        />
        <WelcomeBanner userName="Asha" brandName="Acme Schools" now={new Date(2026, 0, 1, 9)} />
      </DashboardLabelsProvider>,
    );
    expect(screen.getByText('Impossible de charger cet indicateur.')).toBeInTheDocument();
    expect(screen.getByTestId('data-table-card-error')).toHaveTextContent(
      'Impossible de charger Régions.',
    );
    expect(screen.getByTestId('map-drill-down-empty')).toHaveTextContent('Aucune région');
    expect(screen.getByTestId('radar-comparison-error')).toHaveTextContent(
      'Impossible de charger le radar.',
    );
    expect(screen.getByText('Aucune tâche')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-item-status')).toHaveTextContent('en cours');
    expect(screen.getByTestId('timeline-schedule-empty')).toHaveTextContent('Aucun événement');
    expect(screen.getByText('Rien à faire')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Priorité haute: Valider' })).toBeInTheDocument();
    expect(screen.getByText('haute')).toBeInTheDocument();
    expect(screen.getByTestId('welcome-banner-greeting')).toHaveTextContent('Bonjour, Asha');
    expect(screen.getByTestId('welcome-banner-subtitle')).toHaveTextContent(
      'Bon retour sur Acme Schools.',
    );
  });

  it('keeps the English defaults outside a provider', () => {
    render(<TaskChecklist title="Tasks" tasks={[]} />);
    expect(screen.getByText('No pending tasks')).toBeInTheDocument();
    expect(greetingForHour(9)).toBe('Good morning');
  });
});
