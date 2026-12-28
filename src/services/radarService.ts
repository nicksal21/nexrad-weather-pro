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
  summary: SweepSummary;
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

export const getNearestStation = async (lat: number, lon: number, query?: string) => {
  const url = query 
    ? `/api/radar/station?lat=${lat}&lon=${lon}&query=${encodeURIComponent(query)}`
    : `/api/radar/station?lat=${lat}&lon=${lon}`;
  const response = await axios.get(url);
  return response.data;
};

export const processRadarData = async (stationId: string) => {
  const response = await axios.post('/api/radar/process', { stationId }, { timeout: 120000 });
  return response.data;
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

export const geocodeLocation = async (location: string): Promise<GeocodeResult> => {
  const response = await axios.post('/api/geocode', { location }, { headers: geminiHeaders() });
  return response.data;
};

export const analyzeRadarData = async (
  radar: RadarData,
  userLocation: { name: string; lat: number; lon: number } | null
): Promise<string> => {
  // The first and latest frames, so the analysis can compare them for movement.
  const { frames } = radar;
  const chosen = frames.length > 1 ? [frames[0], frames[frames.length - 1]] : frames;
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
  const response = await axios.post('/api/radar/analyze', payload, { headers: geminiHeaders(), timeout: 120000 });
  return response.data.analysis;
};
