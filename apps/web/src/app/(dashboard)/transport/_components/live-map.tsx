'use client';

/**
 * Inline SVG equirectangular projection of lat/lng (G-920).
 * No MapLibre / Leaflet. Each marker is a focusable OpenStreetMap link (PRC-L057).
 */
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import type { LiveStop, LiveVehicle } from '@/lib/transport/api';

const WIDTH = 800;
const HEIGHT = 420;
const PAD = 28;

function project(
  points: Array<{ latitude: number; longitude: number }>,
  lat: number,
  lng: number,
): { x: number; y: number } {
  const lats = points.map((p) => p.latitude);
  const lngs = points.map((p) => p.longitude);
  const minLat = Math.min(...lats) - 0.01;
  const maxLat = Math.max(...lats) + 0.01;
  const minLng = Math.min(...lngs) - 0.01;
  const maxLng = Math.max(...lngs) + 0.01;
  const x = PAD + ((lng - minLng) / (maxLng - minLng || 1)) * (WIDTH - PAD * 2);
  const y = PAD + ((maxLat - lat) / (maxLat - minLat || 1)) * (HEIGHT - PAD * 2);
  return { x, y };
}

/** Markers closer than this (SVG units, the marker size) vertically sit in one row. */
const ROW_TOLERANCE = 20;

/**
 * AIT-T11-011 (WCAG 2.4.3 Focus Order): markers are placed by geography, so DOM (Tab) order
 * in route or ping order made focus jump up and back across the map. Markers are emitted in
 * reading order instead: top to bottom, and left to right within a row.
 */
export function readingOrder<T extends { x: number; y: number }>(markers: T[]): T[] {
  const byY = [...markers].sort((a, b) => a.y - b.y);
  const rows: T[][] = [];
  for (const marker of byY) {
    const row = rows[rows.length - 1];
    if (row && marker.y - row[0]!.y < ROW_TOLERANCE) row.push(marker);
    else rows.push([marker]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
}

export function LiveMapSvg({ vehicles, stops }: { vehicles: LiveVehicle[]; stops: LiveStop[] }) {
  const points = [
    ...stops.map((s) => ({ latitude: s.latitude, longitude: s.longitude })),
    ...vehicles.map((v) => ({ latitude: v.latitude, longitude: v.longitude })),
  ];
  if (points.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        No mapped stops or GPS pings yet. Add stop coordinates and ingest a ping to plot the
        corridor.
      </p>
    );
  }

  const markers = readingOrder([
    ...stops.map((stop) => ({
      kind: 'stop' as const,
      stop,
      ...project(points, stop.latitude, stop.longitude),
    })),
    ...vehicles.map((bus) => ({
      kind: 'bus' as const,
      bus,
      label: bus.registrationNumber ?? 'Bus',
      ...project(points, bus.latitude, bus.longitude),
    })),
  ]);
  return (
    <figure className="space-y-2">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="group"
        aria-label="Live transport map of stops and buses"
        className="h-auto w-full max-w-full rounded-md border border-border bg-muted/30"
        data-testid="transport-live-map"
      >
        <title>Stops (circles) and buses (squares) on an equirectangular projection</title>
        {markers.map((marker) =>
          marker.kind === 'stop' ? (
            <a
              key={`stop-${marker.stop.id}`}
              href={marker.stop.osmUrl}
              aria-label={`Stop ${marker.stop.name} — open in OpenStreetMap`}
              data-testid="transport-live-stop-marker"
              className="focus:outline-none [&:focus-visible>circle]:stroke-foreground [&:focus-visible>circle]:stroke-[3]"
            >
              <title>{marker.stop.name}</title>
              <circle cx={marker.x} cy={marker.y} r={10} fill="hsl(var(--primary))" />
              <text
                x={marker.x + 12}
                y={marker.y + 4}
                fontSize="17"
                fill="currentColor"
                className="max-sm:hidden"
              >
                {marker.stop.name}
              </text>
            </a>
          ) : (
            <a
              key={`bus-${marker.bus.vehicleId}`}
              href={marker.bus.osmUrl}
              aria-label={`Bus ${marker.label} — open in OpenStreetMap`}
              data-testid="transport-live-bus-marker"
              className="focus:outline-none [&:focus-visible>rect]:stroke-foreground [&:focus-visible>rect]:stroke-[3]"
            >
              <title>{marker.label}</title>
              <rect
                x={marker.x - 9}
                y={marker.y - 9}
                width={18}
                height={18}
                fill="hsl(var(--destructive))"
              />
              <text
                x={marker.x + 12}
                y={marker.y + 4}
                fontSize="17"
                fill="currentColor"
                className="max-sm:hidden"
              >
                {marker.label}
              </text>
            </a>
          ),
        )}
      </svg>
      <figcaption className="flex flex-wrap gap-4 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block h-3 w-3 rounded-full bg-primary" />
          Stop ({stops.length})
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block h-3 w-3 bg-destructive" />
          Bus ({vehicles.length})
        </span>
        <span className="sm:hidden">
          Bus registrations are listed below the map; select a marker for its name.
        </span>
      </figcaption>
    </figure>
  );
}

export function LiveMapRefresher() {
  const router = useRouter();
  useEffect(() => {
    // router.refresh() re-renders the dynamic server page: one request per tick.
    const id = setInterval(() => {
      router.refresh();
    }, 15_000);
    return () => clearInterval(id);
  }, [router]);
  return null;
}
