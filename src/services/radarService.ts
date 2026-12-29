import axios from 'axios';
import { getStoredApiKey } from '@/lib/geminiApiKey';
import type { SweepSummary } from '../analysis';

export interface RadarStation {
  id: string;
  properties: {
    name: string;
    id: string;
    stationType?: string;
  };
  geometry: {
    coordinates: [number, number];
  };
}

export interface RadarFrame {
  reflectivity: string;
  velocity: string;
  spectralWidth: string;
  reflectivityMap?: string;
  velocityMap?: string;
  summary: SweepSummary | null;
  bounds: [[number, number], [number, number]];
  elevation: number;
  timestamp: string;
}

export interface RadarData {
  frames: RadarFrame[];
  stationId: string;
  stationName: string;
  stationCoords: [number, number];
}

export const getNearestStation = async (lat: number, lon: number, signal: AbortSignal) => {
  const response = await axios.get(`/api/radar/station?lat=${lat}&lon=${lon}`, { signal });
  return response.data;
};

export interface ScanList {
  stationId: string;
  stationName: string;
  stationCoords: [number, number];
  scans: string[];
  maxFrames: number;
}

export interface Example {
  title: string;
  scan: string; // the newest scan shown
  stationId: string;
  stationName: string;
  stationCoords: [number, number];
  frames: RadarFrame[];
  analysis: string;
  analysisBy: string;
}

// Saved with the app, so it needs no key and no radar server.
export const loadExample = async (signal: AbortSignal): Promise<Example> => {
  const response = await axios.get('/example/example.json', { signal, timeout: 30000 });
  return response.data;
};

export const listRadarScans = async (stationId: string, signal: AbortSignal, upTo?: string): Promise<ScanList> => {
  const response = await axios.post('/api/radar/scans', { stationId, upTo }, { signal, timeout: 60000 });
  return response.data;
};

// Returns null for a scan that holds nothing to draw.
export const loadRadarFrame = async (
  scan: string,
  role: 'latest' | 'earlier' | null,
  signal: AbortSignal
): Promise<RadarFrame | null> => {
  const response = await axios.post('/api/radar/frame', { scan, role }, { signal, timeout: 120000 });
  return response.data.frame;
};

const geminiHeaders = () => {
  const key = getStoredApiKey();
  return key ? { 'x-gemini-key': key } : {};
};

export interface GeocodeResult {
  lat: number;
  lon: number;
  resolvedName: string;
}

export const geocodeLocation = async (location: string, signal: AbortSignal): Promise<GeocodeResult> => {
  const response = await axios.post('/api/geocode', { location }, { headers: geminiHeaders(), signal });
  return response.data;
};

export const analyzeRadarData = async (
  radar: RadarData,
  userLocation: { name: string; lat: number; lon: number } | null,
  signal: AbortSignal
): Promise<string> => {
  // The latest frame, plus an earlier one to compare for movement.
  const chosen = radar.frames.filter((frame) => frame.reflectivityMap);
  const payload = {
    stationId: radar.stationId,
    userLocation,
    frames: chosen.map(({ reflectivityMap, velocityMap, timestamp, elevation, summary }) => ({
      reflectivityMap,
      velocityMap,
      timestamp,
      elevation,
      summary,
    })),
  };
  const response = await axios.post('/api/radar/analyze', payload, { headers: geminiHeaders(), signal, timeout: 120000 });
  return response.data.analysis;
};
