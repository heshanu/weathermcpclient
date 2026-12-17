
'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import dynamic from 'next/dynamic';

const HeatMapCanvas = dynamic(() => import('./HeatMapCanvas'), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full min-h-[380px] rounded-xl bg-slate-900 flex items-center justify-center text-xs text-slate-400">
      Loading map...
    </div>
  ),
});

type ActiveTab = 'heatmap' | 'env_params';

type JobStatus = 'processing' | 'completed' | 'failed';

interface JobRecord {
  activityId: string;
  tool: 'heatmap';
  status: JobStatus;
  createdAt: string;
  result?: any;
  error?: string;
}

interface McpResponse {
  ok?: boolean;
  error?: string | {
    message?: string;
    category?: string;
    field?: string;
  };
  message?: string;
  result?: {
    tool?: string;
    value?: any;
    structuredContent?: any;
    content?: any[];
    status?: string;
    [key: string]: any;
  };
  trace?: {
    trace_id: string;
    latency_ms: number;
    cost_credits: number;
    status: string;
  };
}

export interface HeatStats {
  featureCount: number;
  minVal: number | null;
  maxVal: number | null;
  avgVal: number | null;
  metricKey: string | null;
}

const POLLING_INTERVAL = 7000;

const INITIAL_STATS: HeatStats = {
  featureCount: 0,
  minVal: null,
  maxVal: null,
  avgVal: null,
  metricKey: null,
};

const GEOJSON_TYPES = new Set([
  'FeatureCollection',
  'Feature',
  'Polygon',
  'MultiPolygon',
  'Point',
  'MultiPoint',
  'LineString',
  'MultiLineString',
]);

function parseMaybeJson(value: any): any {
  if (typeof value !== 'string') return value;

  const trimmed = value.trim();

  if (
    !trimmed.startsWith('{') &&
    !trimmed.startsWith('[')
  ) {
    return value;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function normalizeStatus(value: unknown): JobStatus {
  const status = String(value ?? '').toLowerCase();

  if (
    ['completed', 'complete', 'done', 'succeeded', 'success'].includes(status)
  ) {
    return 'completed';
  }

  if (
    ['failed', 'error', 'cancelled', 'canceled'].includes(status)
  ) {
    return 'failed';
  }

  return 'processing';
}

function extractErrorMessage(
  data: McpResponse,
  status: number
): string {
  if (typeof data.error === 'string' && data.error.trim()) {
    return data.error;
  }

  if (
    typeof data.error === 'object' &&
    data.error?.message
  ) {
    return data.error.message;
  }

  return data.message || `Request failed (${status})`;
}

/**
 * Extract the actual result from an MCP response.
 */
function unwrapMcpResult(data: McpResponse): any {
  const result = data.result;

  if (!result) return data;

  if (result.value !== undefined) {
    return parseMaybeJson(result.value);
  }

  if (result.structuredContent !== undefined) {
    return parseMaybeJson(result.structuredContent);
  }

  const textBlock = result.content?.find(
    (item: any) =>
      item?.type === 'text' &&
      typeof item.text === 'string'
  );

  if (textBlock) {
    return parseMaybeJson(textBlock.text);
  }

  return result;
}

/**
 * Validate a GeoJSON object.
 */
function isGeoJsonObject(value: any): boolean {
  if (!value || typeof value !== 'object') return false;

  if (!GEOJSON_TYPES.has(value.type)) return false;

  if (
    value.type === 'FeatureCollection' &&
    !Array.isArray(value.features)
  ) {
    return false;
  }

  if (
    value.type === 'Feature' &&
    !value.geometry
  ) {
    return false;
  }

  return true;
}

/**
 * Recursively locate GeoJSON inside MCP responses.
 */
function extractGeoJson(
  payload: any,
  depth = 0
): any | null {
  if (depth > 8 || payload == null) return null;

  const target = parseMaybeJson(payload);

  if (!target || typeof target !== 'object') {
    return null;
  }

  if (isGeoJsonObject(target)) {
    return target;
  }

  const priorityKeys = [
    'map_data',
    'geojson',
    'geo_json',
    'heatmap',
    'result',
    'value',
    'data',
    'output',
    'structuredContent',
  ];

  for (const key of priorityKeys) {
    if (target[key] == null) continue;

    const found = extractGeoJson(
      target[key],
      depth + 1
    );

    if (found) return found;
  }

  // Also support MCP text content.
  if (Array.isArray(target.content)) {
    for (const item of target.content) {
      if (typeof item?.text !== 'string') continue;

      const found = extractGeoJson(
        item.text,
        depth + 1
      );

      if (found) return found;
    }
  }

  return null;
}

/**
 * Extract raster image URLs or Base64 images.
 */
function extractImageSrc(
  payload: any,
  depth = 0
): string | null {
  if (depth > 8 || payload == null) return null;

  const target = parseMaybeJson(payload);

  if (typeof target === 'string') {
    const value = target.trim();

    if (value.startsWith('data:image/')) {
      return value;
    }

    if (
      /^(https?:\/\/|\/)/i.test(value) &&
      (
        /\.(png|jpe?g|webp|gif|svg|bmp)(\?.*)?$/i.test(value) ||
        /(image|heatmap|raster|thumbnail|preview)/i.test(value)
      )
    ) {
      return value;
    }

    return null;
  }

  if (typeof target !== 'object') return null;

  const imageKeys = [
    'image_url',
    'heatmap_image',
    'heatmap_url',
    'preview_url',
    'png_url',
    'jpeg_url',
    'jpg_url',
    'raster_url',
    'thumbnail_url',
    'img_url',
    'download_url',
    'map_url',
    'file_url',
    'image',
    'image_base64',
    'heatmap_base64',
    'base64_image',
    'png_base64',
    'base64',
  ];

  for (const key of imageKeys) {
    if (target[key] == null) continue;

    const raw = target[key];

    if (
      typeof raw === 'string' &&
      /base64/i.test(key) &&
      raw.replace(/\s/g, '').length > 100
    ) {
      return `data:image/png;base64,${raw.replace(/\s/g, '')}`;
    }

    const found = extractImageSrc(raw, depth + 1);

    if (found) return found;
  }

  // MCP content blocks.
  if (Array.isArray(target.content)) {
    for (const item of target.content) {
      if (item?.type === 'image' && item.data) {
        const mimeType = item.mimeType || 'image/png';

        return `data:${mimeType};base64,${item.data}`;
      }

      const found = extractImageSrc(item, depth + 1);

      if (found) return found;
    }
  }

  return null;
}

/**
 * Get status using explicit server status first.
 */
function getResultStatus(value: any): JobStatus {
  const geoJson = extractGeoJson(value);
  const image = extractImageSrc(value);

  if (geoJson || image) {
    return 'completed';
  }

  return normalizeStatus(
    value?.status ??
    value?.job_status ??
    value?.state
  );
}

export default function FortyGuardWorkspace() {
  // ---------------------------------------
  // UI STATE
  // ---------------------------------------

  const [activeTab, setActiveTab] =
    useState<ActiveTab>('heatmap');

  const [loading, setLoading] = useState(false);

  const [error, setError] = useState<string | null>(null);

  // ---------------------------------------
  // SHARED PARAMETERS
  // ---------------------------------------

  const [latitude, setLatitude] = useState('40.776676');

  const [longitude, setLongitude] = useState('-73.971321');

  const [dateTime, setDateTime] =
    useState('2026-12-17T14:00');

  const [filterType, setFilterType] = useState<number>(3);

  // ---------------------------------------
  // HEATMAP PARAMETERS
  // ---------------------------------------

  const [analyticType, setAnalyticType] =
    useState<'tcm' | 'time_of_measure' | 'exceedance' | 'persistence'>('tcm');

  const [mapType, setMapType] =
    useState<'bm' | 'tcm' | 'tccm'>('tcm');

  const [granularity, setGranularity] =
    useState<'60' | '80' | '100'>('80');

  // ---------------------------------------
  // MCP OUTPUT
  // ---------------------------------------

  const [latestResponse, setLatestResponse] =
    useState<McpResponse | null>(null);

  const [jobs, setJobs] = useState<JobRecord[]>([]);

  const [selectedJobId, setSelectedJobId] =
    useState<string | null>(null);

  const [showRawJson, setShowRawJson] = useState(false);

  const [imageLoadFailed, setImageLoadFailed] =
    useState(false);

  const [heatStats, setHeatStats] =
    useState<HeatStats>(INITIAL_STATS);

  // Prevent duplicate requests for the same job.
  const pollingInFlightRef = useRef<Set<string>>(new Set());

  // ---------------------------------------
  // COORDINATES
  // ---------------------------------------

  const parsedLat = Number(latitude);
  const parsedLng = Number(longitude);

  const coordinatesValid =
    Number.isFinite(parsedLat) &&
    Number.isFinite(parsedLng) &&
    parsedLat >= -90 &&
    parsedLat <= 90 &&
    parsedLng >= -180 &&
    parsedLng <= 180;

  // ---------------------------------------
  // BUILD POLYGON
  // ---------------------------------------

  const buildBoxPolygon = useCallback(
    (lat: number, lng: number, delta = 0.015) => {
      return {
        type: 'Polygon',
        coordinates: [
          [
            [lng - delta, lat - delta],
            [lng + delta, lat - delta],
            [lng + delta, lat + delta],
            [lng - delta, lat + delta],
            [lng - delta, lat - delta],
          ],
        ],
      };
    },
    []
  );

  // ---------------------------------------
  // MCP API CALL
  // ---------------------------------------

  const callTool = useCallback(
    async (
      toolName: string,
      args: Record<string, any>,
      options?: { silent?: boolean }
    ) => {
      const silent = Boolean(options?.silent);

      if (!silent) {
        setLoading(true);
        setError(null);
      }

      try {
        const response = await fetch('/api/fortyguard', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            tool: toolName,
            arguments: args,
          }),
        });

        const responseText = await response.text();

        let data: McpResponse;

        try {
          data = JSON.parse(responseText);
        } catch {
          throw new Error(
            `Invalid API response (${response.status}).`
          );
        }

        if (!response.ok || data.ok === false) {
          throw new Error(
            extractErrorMessage(data, response.status)
          );
        }

        // Do not let background polling overwrite the
        // latest manually requested MCP output.
        if (!silent) {
          setLatestResponse(data);
        }

        // ---------------------------------------
        // HEATMAP CREATION
        // ---------------------------------------

        if (toolName === 'heatmap') {
          const value = unwrapMcpResult(data);

          const activityId =
            value?.activity_id ??
            value?.activityId;

          if (!activityId) {
            throw new Error(
              'Heatmap response did not contain an activity_id.'
            );
          }

          const id = String(activityId);

          const status = getResultStatus(value);

          const newJob: JobRecord = {
            activityId: id,
            tool: 'heatmap',
            status,
            createdAt: new Date().toISOString(),
            result: value,
          };

          setJobs((previous) => [
            newJob,
            ...previous.filter(
              (job) => job.activityId !== id
            ),
          ]);

          setSelectedJobId(id);

          setImageLoadFailed(false);

          setHeatStats(INITIAL_STATS);
        }

        // ---------------------------------------
        // HEATMAP READ
        // ---------------------------------------

        if (toolName === 'heatmap_read') {
          const activityId = String(args.activity_id);

          const value = unwrapMcpResult(data);

          const nextStatus = getResultStatus(value);

          setJobs((previous) =>
            previous.map((job) => {
              if (job.activityId !== activityId) {
                return job;
              }

              return {
                ...job,
                status: nextStatus,
                result: value ?? job.result,
                error:
                  nextStatus === 'failed'
                    ? value?.error || value?.message || 'Heatmap job failed'
                    : undefined,
              };
            })
          );

          setImageLoadFailed(false);
        }

        return data;
      } catch (err: any) {
        const message =
          err?.message || 'Failed to call FortyGuard MCP tool';

        if (!silent) {
          setError(message);
        }

        throw err;
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    []
  );

  // ---------------------------------------
  // AUTOMATIC JOB POLLING
  // ---------------------------------------

  useEffect(() => {
    const processingJobs = jobs.filter(
      (job) => job.status === 'processing'
    );

    if (processingJobs.length === 0) return;

    const pollJobs = async () => {
      for (const job of processingJobs) {
        if (
          pollingInFlightRef.current.has(job.activityId)
        ) {
          continue;
        }

        pollingInFlightRef.current.add(job.activityId);

        try {
          await callTool(
            'heatmap_read',
            {
              activity_id: job.activityId,
            },
            {
              silent: true,
            }
          );
        } catch (err) {
          console.warn(
            `Failed polling ${job.activityId}:`,
            err
          );
        } finally {
          pollingInFlightRef.current.delete(job.activityId);
        }
      }
    };

    const interval = setInterval(
      pollJobs,
      POLLING_INTERVAL
    );

    return () => {
      clearInterval(interval);
    };
  }, [jobs, callTool]);

  // ---------------------------------------
  // SELECTED JOB
  // ---------------------------------------

  const activeJob = useMemo(() => {
    if (!selectedJobId) return null;

    return (
      jobs.find(
        (job) => job.activityId === selectedJobId
      ) ?? null
    );
  }, [jobs, selectedJobId]);

  const activeGeoJson = useMemo(
    () => extractGeoJson(activeJob?.result),
    [activeJob]
  );

  const activeImageSrc = useMemo(
    () => extractImageSrc(activeJob?.result),
    [activeJob]
  );

  // ---------------------------------------
  // RESET IMAGE STATE WHEN JOB CHANGES
  // ---------------------------------------

  useEffect(() => {
    setImageLoadFailed(false);
    setHeatStats(INITIAL_STATS);
  }, [selectedJobId, activeImageSrc]);

  // ---------------------------------------
  // RUN MCP TOOL
  // ---------------------------------------

  const handleRun = async () => {
    setError(null);

    if (!coordinatesValid) {
      setError(
        'Invalid coordinates. Latitude must be between -90 and 90 and longitude between -180 and 180.'
      );
      return;
    }

    if (!dateTime || Number.isNaN(new Date(dateTime).getTime())) {
      setError('Please enter a valid date and time.');
      return;
    }

    const startDate = dateTime.slice(0, 10);

    if (activeTab === 'env_params') {
      await callTool('env_params', {
        latitude: parsedLat,
        longitude: parsedLng,
        date_time: {
          start_date: startDate,
          filter_type: filterType,
        },
        datetime: new Date(dateTime).toISOString(),
      });

      return;
    }

    await callTool('heatmap', {
      polygon_aoi: buildBoxPolygon(
        parsedLat,
        parsedLng
      ),
      date_time: {
        start_date: startDate,
        filter_type: filterType,
      },
      analytic_type: analyticType,
      map_type: mapType,
      granularity: Number(granularity),
    });
  };

  // ---------------------------------------
  // MANUAL POLLING
  // ---------------------------------------

  const handlePollJob = async (activityId: string) => {
    setSelectedJobId(activityId);

    try {
      await callTool('heatmap_read', {
        activity_id: activityId,
      });
    } catch {
      // Error is already handled by callTool.
    }
  };

  // ---------------------------------------
  // UI
  // ---------------------------------------

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col lg:flex-row">

      {/* =====================================
          SIDEBAR
      ====================================== */}

      <aside className="w-full lg:w-80 border-b lg:border-b-0 lg:border-r border-slate-800 bg-slate-900 p-5 flex flex-col gap-6">

        <div>
          <h1 className="text-lg font-semibold tracking-tight">
            FortyGuard Console
          </h1>

          <p className="text-xs text-slate-400 mt-1">
            MCP Heatmap &amp; Environment Workspace
          </p>
        </div>

        {/* TAB SWITCHER */}

        <div className="grid grid-cols-2 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">

          <button
            type="button"
            onClick={() => setActiveTab('heatmap')}
            className={`py-2 text-xs font-medium rounded-md transition ${
              activeTab === 'heatmap'
                ? 'bg-orange-500 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Heatmap
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('env_params')}
            className={`py-2 text-xs font-medium rounded-md transition ${
              activeTab === 'env_params'
                ? 'bg-orange-500 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Env Params
          </button>

        </div>

        {/* PARAMETERS */}

        <div className="flex flex-col gap-3 text-sm">

          <div className="grid grid-cols-2 gap-2">

            <label className="flex flex-col gap-1">
              <span className="text-xs text-slate-400">
                Latitude
              </span>

              <input
                type="number"
                step="any"
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-xs text-slate-400">
                Longitude
              </span>

              <input
                type="number"
                step="any"
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>

          </div>

          <label className="flex flex-col gap-1">
            <span className="text-xs text-slate-400">
              Date &amp; Time
            </span>

            <input
              type="datetime-local"
              value={dateTime}
              onChange={(e) => setDateTime(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
            />
          </label>

          {activeTab === 'heatmap' && (
            <>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-slate-400">
                  Analytic Type
                </span>

                <select
                  value={analyticType}
                  onChange={(e) =>
                    setAnalyticType(e.target.value as any)
                  }
                  className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
                >
                  <option value="tcm">tcm</option>
                  <option value="time_of_measure">
                    time_of_measure
                  </option>
                  <option value="exceedance">
                    exceedance
                  </option>
                  <option value="persistence">
                    persistence
                  </option>
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2">

                <label className="flex flex-col gap-1">
                  <span className="text-xs text-slate-400">
                    Map Type
                  </span>

                  <select
                    value={mapType}
                    onChange={(e) =>
                      setMapType(e.target.value as any)
                    }
                    className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
                  >
                    <option value="bm">bm</option>
                    <option value="tcm">tcm</option>
                    <option value="tccm">tccm</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-xs text-slate-400">
                    Granularity
                  </span>

                  <select
                    value={granularity}
                    onChange={(e) =>
                      setGranularity(e.target.value as any)
                    }
                    className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
                  >
                    <option value="60">60m</option>
                    <option value="80">80m</option>
                    <option value="100">100m</option>
                  </select>
                </label>

              </div>
            </>
          )}

          <label className="flex flex-col gap-1">
            <span className="text-xs text-slate-400">
              Filter Type
            </span>

            <input
              type="number"
              value={filterType}
              onChange={(e) =>
                setFilterType(Number(e.target.value))
              }
              className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs"
            />
          </label>

          <button
            type="button"
            onClick={handleRun}
            disabled={loading}
            className="mt-2 w-full bg-orange-500 hover:bg-orange-600 disabled:opacity-50 text-white font-medium text-xs py-2.5 rounded-md transition"
          >
            {loading
              ? 'Calling MCP Tool...'
              : `Run ${activeTab}`}
          </button>

          {error && (
            <div className="p-2.5 rounded-md bg-red-950/70 border border-red-800 text-red-200 text-xs">
              {error}
            </div>
          )}

        </div>

        {/* =====================================
            ASYNC JOB QUEUE
        ====================================== */}

        <div className="pt-4 border-t border-slate-800 flex-1 overflow-y-auto">

          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-3">
            Async Heatmap Jobs
          </h2>

          {jobs.length === 0 ? (
            <p className="text-xs text-slate-500">
              No queued heatmap jobs yet.
            </p>
          ) : (
            <ul className="space-y-2">

              {jobs.map((job) => (
                <li
                  key={job.activityId}
                  className={`p-2.5 rounded-md bg-slate-950 border text-xs ${
                    selectedJobId === job.activityId
                      ? 'border-orange-500'
                      : 'border-slate-800'
                  }`}
                >

                  <button
                    type="button"
                    onClick={() => setSelectedJobId(job.activityId)}
                    className="w-full text-left"
                  >
                    <div className="flex items-center justify-between gap-2">

                      <span className="font-mono text-slate-300 truncate max-w-[150px]">
                        {job.activityId}
                      </span>

                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] ${
                          job.status === 'completed'
                            ? 'bg-emerald-900/60 text-emerald-300'
                            : job.status === 'failed'
                              ? 'bg-red-900/60 text-red-300'
                              : 'bg-amber-900/60 text-amber-300'
                        }`}
                      >
                        {job.status}
                      </span>

                    </div>
                  </button>

                  {job.error && (
                    <p className="text-red-300 mt-2">
                      {job.error}
                    </p>
                  )}

                  <button
                    type="button"
                    onClick={() => handlePollJob(job.activityId)}
                    disabled={loading || job.status === 'completed' || job.status === 'failed'}
                    className="w-full mt-2 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-[11px]"
                  >
                    Check Status Now
                  </button>

                </li>
              ))}

            </ul>
          )}

        </div>

      </aside>

      {/* =====================================
          MAIN CONTENT
      ====================================== */}

      <main className="flex-1 flex flex-col min-w-0">

        <section className="flex-1 min-h-[400px] bg-slate-950 p-4 border-b border-slate-800 flex flex-col xl:flex-row gap-4">

          {/* MAP CANVAS */}

          <div className="flex-1 min-h-[360px] relative rounded-xl overflow-hidden">

            <HeatMapCanvas
              latitude={parsedLat}
              longitude={parsedLng}
              geoJsonData={activeGeoJson}
              onStatsComputed={setHeatStats}
            />

            {!activeJob && (
              <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                <div className="bg-slate-900/90 border border-slate-700 rounded-lg px-4 py-3 text-xs text-slate-300">
                  Run a heatmap request to display map data.
                </div>
              </div>
            )}

          </div>

          {/* HEATMAP INFORMATION PANEL */}

          <aside className="w-full xl:w-72 rounded-xl bg-slate-900 border border-slate-800 p-4 flex flex-col justify-between gap-4 text-xs">

            <div className="space-y-3">

              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">
                  Heatmap Layer
                </h2>

                <span className="text-[11px] text-slate-400 uppercase">
                  {analyticType}
                </span>
              </div>

              {activeJob?.status === 'processing' && (
                <div className="p-3 rounded-lg bg-amber-950/40 border border-amber-800 text-amber-300">
                  <div className="flex items-center gap-2">
                    <span className="animate-pulse">●</span>
                    Heatmap is processing...
                  </div>
                  <p className="mt-1 text-[11px] text-amber-200/70">
                    Waiting for heatmap_read response.
                  </p>
                </div>
              )}

              {activeJob?.status === 'failed' && (
                <div className="p-3 rounded-lg bg-red-950/40 border border-red-800 text-red-300">
                  Heatmap processing failed.
                  {activeJob.error && (
                    <p className="mt-1">{activeJob.error}</p>
                  )}
                </div>
              )}

              {activeImageSrc && !imageLoadFailed ? (

                <>
                  <div className="rounded-lg overflow-hidden border border-slate-800 bg-slate-950">

                    <img
                      src={activeImageSrc}
                      alt="FortyGuard heatmap"
                      onError={() => setImageLoadFailed(true)}
                      className="w-full h-56 object-contain bg-slate-950"
                    />

                  </div>

                  <div className="space-y-1.5 pt-1">

                    <div className="text-slate-400">
                      Intensity Scale
                    </div>

                    <div className="h-2.5 w-full rounded-full bg-gradient-to-r from-blue-500 via-yellow-400 to-red-500" />

                    <div className="flex justify-between text-[11px] text-slate-400 font-mono">
                      <span>{heatStats.minVal ?? 'Low'}</span>
                      <span>{heatStats.maxVal ?? 'High'}</span>
                    </div>

                  </div>
                </>

              ) : activeGeoJson ? (

                <>
                  <div className="grid grid-cols-2 gap-2">

                    <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                      <div className="text-slate-500">
                        Features
                      </div>
                      <div className="font-mono text-sm mt-0.5">
                        {heatStats.featureCount}
                      </div>
                    </div>

                    <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                      <div className="text-slate-500">
                        Metric
                      </div>
                      <div className="font-mono text-sm mt-0.5 truncate">
                        {heatStats.metricKey || 'n/a'}
                      </div>
                    </div>

                    <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                      <div className="text-slate-500">
                        Min / Avg
                      </div>
                      <div className="font-mono mt-0.5">
                        {heatStats.minVal ?? '-'} / {heatStats.avgVal ?? '-'}
                      </div>
                    </div>

                    <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                      <div className="text-slate-500">
                        Max
                      </div>
                      <div className="font-mono mt-0.5">
                        {heatStats.maxVal ?? '-'}
                      </div>
                    </div>

                  </div>

                  <div className="space-y-1.5 pt-1">
                    <div className="text-slate-400">
                      Intensity Scale
                    </div>

                    <div className="h-2.5 w-full rounded-full bg-gradient-to-r from-blue-500 via-yellow-400 to-red-500" />

                    <div className="flex justify-between text-[11px] text-slate-400 font-mono">
                      <span>{heatStats.minVal ?? 'Low'}</span>
                      <span>{heatStats.maxVal ?? 'High'}</span>
                    </div>
                  </div>
                </>

              ) : (

                <div className="p-3 rounded-lg bg-slate-950/80 border border-slate-800 text-slate-400 leading-relaxed">
                  {activeJob?.status === 'completed'
                    ? 'The job completed, but no supported GeoJSON or image was found in its response.'
                    : 'No GeoJSON heatmap layer loaded yet. Run heatmap and wait for heatmap_read.'}
                </div>

              )}

            </div>

            <div className="text-[11px] text-slate-500 border-t border-slate-800 pt-2.5">
              Click any polygon on the map to inspect its properties.
            </div>

          </aside>

        </section>

        {/* =====================================
            MCP TRACE
        ====================================== */}

        <section className="p-5 bg-slate-900/70 space-y-4">

          <div className="flex items-center justify-between">

            <h2 className="text-sm font-semibold">
              Latest MCP Output &amp; Trace
            </h2>

            <button
              type="button"
              onClick={() => setShowRawJson((value) => !value)}
              className="text-xs text-orange-400 hover:text-orange-300"
            >
              {showRawJson
                ? 'Hide Raw JSON'
                : 'Show Raw JSON'}
            </button>

          </div>

          {latestResponse?.trace && (

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">

              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">
                  Trace ID
                </div>
                <div className="font-mono mt-1 truncate">
                  {latestResponse.trace.trace_id}
                </div>
              </div>

              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">
                  Status
                </div>
                <div className="mt-1 font-medium text-emerald-400">
                  {latestResponse.trace.status}
                </div>
              </div>

              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">
                  Latency
                </div>
                <div className="mt-1 font-mono">
                  {latestResponse.trace.latency_ms} ms
                </div>
              </div>

              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">
                  Cost
                </div>
                <div className="mt-1 font-mono">
                  {latestResponse.trace.cost_credits} credits
                </div>
              </div>

            </div>

          )}

          {showRawJson && latestResponse && (

            <pre className="p-4 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 overflow-x-auto max-h-80">
              {JSON.stringify(latestResponse, null, 2)}
            </pre>

          )}

        </section>

      </main>

    </div>
  );
}
