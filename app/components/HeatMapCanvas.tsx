'use client';

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { HeatStats } from './FortyGuardWorkspace';

interface HeatMapCanvasProps {
  latitude: number;
  longitude: number;
  geoJsonData?: any;
  onStatsComputed?: (stats: HeatStats) => void;
}

function getNumericMetric(props: Record<string, any> | null | undefined): {
  value: number | null;
  key: string | null;
} {
  if (!props || typeof props !== 'object') return { value: null, key: null };

  const preferredKeys = [
    'temp_c',
    'temperature',
    'tcm',
    'value',
    'val',
    'score',
    'index',
    'exceedance',
    'persistence',
  ];

  for (const key of preferredKeys) {
    if (typeof props[key] === 'number' && Number.isFinite(props[key])) {
      return { value: props[key], key };
    }
  }

  for (const [key, raw] of Object.entries(props)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return { value: raw, key };
    }
  }

  return { value: null, key: null };
}

function getHeatColor(val: number | null, min: number, max: number): string {
  if (val === null || max === min) return '#f97316';
  const ratio = Math.max(0, Math.min(1, (val - min) / (max - min)));
  if (ratio < 0.33) return '#3b82f6';
  if (ratio < 0.66) return '#eab308';
  return '#ef4444';
}

export default function HeatMapCanvas({
  latitude,
  longitude,
  geoJsonData,
  onStatsComputed,
}: HeatMapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current).setView([latitude, longitude], 13);

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    layerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const group = layerRef.current;
    if (!map || !group) return;

    group.clearLayers();
    map.setView([latitude, longitude], map.getZoom());

    L.circleMarker([latitude, longitude], {
      radius: 7,
      color: '#f97316',
      fillColor: '#f97316',
      fillOpacity: 0.85,
    })
      .bindPopup(`Target: ${latitude.toFixed(4)}, ${longitude.toFixed(4)}`)
      .addTo(group);

    if (!geoJsonData) {
      onStatsComputed?.({
        featureCount: 0,
        minVal: null,
        maxVal: null,
        avgVal: null,
        metricKey: null,
      });
      return;
    }

    const features: any[] = Array.isArray(geoJsonData?.features)
      ? geoJsonData.features
      : geoJsonData?.type === 'Feature'
      ? [geoJsonData]
      : [];

    const values: number[] = [];
    let detectedKey: string | null = null;

    for (const f of features) {
      const { value, key } = getNumericMetric(f?.properties);
      if (!detectedKey && key) detectedKey = key;
      if (value !== null) values.push(value);
    }

    const minVal = values.length ? Math.min(...values) : null;
    const maxVal = values.length ? Math.max(...values) : null;
    const avgVal = values.length
      ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2))
      : null;

    onStatsComputed?.({
      featureCount: features.length,
      minVal,
      maxVal,
      avgVal,
      metricKey: detectedKey,
    });

    const geoLayer = L.geoJSON(geoJsonData, {
      style: (feature) => {
        const { value } = getNumericMetric(feature?.properties);
        const color =
          minVal !== null && maxVal !== null
            ? getHeatColor(value, minVal, maxVal)
            : '#fb923c';
        return {
          color,
          fillColor: color,
          weight: 1,
          fillOpacity: 0.55,
        };
      },
      onEachFeature: (feature, layer) => {
        if (feature?.properties && Object.keys(feature.properties).length > 0) {
          const entries = Object.entries(feature.properties)
            .slice(0, 6)
            .map(([k, v]) => `<div><strong>${k}</strong>: ${String(v)}</div>`)
            .join('');
          layer.bindPopup(`<div class="text-xs">${entries}</div>`);
        }
      },
    }).addTo(group);

    const bounds = geoLayer.getBounds();
    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [24, 24] });
    }
  }, [latitude, longitude, geoJsonData]);

  return <div ref={containerRef} className="w-full h-full min-h-[380px] rounded-xl z-0" />;
}