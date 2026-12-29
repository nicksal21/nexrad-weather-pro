import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Search, Wind, CloudRain, Loader2, Play, Pause, FastForward, Rewind, Info, AlertTriangle, ChevronLeft, ChevronRight, Layers } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import ReactMarkdown from 'react-markdown';
import { MapContainer, TileLayer, ImageOverlay, Marker, useMap } from 'react-leaflet';
import L from 'leaflet';
import { getNearestStation, loadExample, listRadarScans, loadRadarFrame, geocodeLocation, analyzeRadarData, RadarData, RadarFrame } from './services/radarService';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { LoadingClouds, LoadingStrip } from '@/components/LoadingClouds';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { NEXRAD_STATIONS } from './stations';
import { BR_TABLE, BV_TABLE, SW_TABLE, ColorStop } from './colorTables';
import { ApiKeySettings } from '@/components/ApiKeySettings';
import { getStoredApiKey } from '@/lib/geminiApiKey';

const stationMap = new Map();
NEXRAD_STATIONS.forEach(s => {
  stationMap.set(s.icao.toUpperCase(), s);
  stationMap.set(s.name.toUpperCase(), s);
  if (s.icao.startsWith('K') || s.icao.startsWith('P') || s.icao.startsWith('T')) {
    stationMap.set(s.icao.substring(1).toUpperCase(), s);
  }
});

// Fix Leaflet icon issue
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

interface RadarMapProps {
  data: RadarData;
  mode: 'loop' | 'latest';
  layerType: 'reflectivity' | 'velocity' | 'spectralWidth';
  mapTheme: 'dark' | 'light';
  resetCounter: number;
  progress: { loaded: number; total: number } | null;
}

function MapController({ center, bounds, resetCounter }: { center: [number, number], bounds?: L.LatLngBoundsExpression, resetCounter: number }) {
  const map = useMap();
  
  // Only set view on initial load or when station changes or reset is clicked
  useEffect(() => {
    map.setView(center, 8);
    if (bounds) {
      map.setMaxBounds(bounds);
    }
  }, [center, map, bounds, resetCounter]);

  return null;
}


const LEGENDS: Record<'reflectivity' | 'velocity' | 'spectralWidth', { table: ColorStop[]; labels: number[]; unit: string }> = {
  reflectivity: { table: BR_TABLE, labels: [-30, 10, 20, 35, 50, 65, 75], unit: 'dBZ' },
  velocity: { table: BV_TABLE, labels: [-120, -90, -65, -40, -15, 0, 15, 40, 65, 120], unit: 'knots; negative is toward the radar' },
  spectralWidth: { table: SW_TABLE, labels: [0, 8, 16, 24, 32], unit: 'knots' },
};

// Drawn from the same tables that color the radar, so the two always match.
function ColorScale({ type }: { type: 'reflectivity' | 'velocity' | 'spectralWidth' }) {
  const { table, labels, unit } = LEGENDS[type];
  const stops = [...table].sort((a, b) => a.val - b.val);
  const ascending = table[0].val < table[table.length - 1].val;
  const min = stops[0].val;
  const max = stops[stops.length - 1].val;
  const percent = (val: number) => ((val - min) / (max - min)) * 100;
  const css = ([red, green, blue, alpha]: number[]) => `rgba(${red}, ${green}, ${blue}, ${alpha / 255})`;

  // Each entry runs from c1 at its own value to c2 at the next value along the table.
  const gradient = table
    .flatMap((stop, i) => {
      const next = table[i + 1];
      return next
        ? [
            { at: percent(stop.val), color: css(stop.c1) },
            { at: percent(next.val), color: css(stop.c2 ?? next.c1) },
          ]
        : [{ at: percent(stop.val), color: css(stop.c1) }];
    });
  if (!ascending) gradient.reverse();

  return (
    <div className="flex flex-col gap-1 min-w-[240px] w-full max-w-md">
      <div
        className="h-3 border border-[#141414]/10 w-full"
        style={{ background: `linear-gradient(to right, ${gradient.map((g) => `${g.color} ${g.at}%`).join(', ')})` }}
      />
      <div className="relative w-full h-3">
        {labels.map((val) => (
          <span
            key={val}
            className="absolute top-0 text-[9px] font-mono opacity-70 transform -translate-x-1/2"
            style={{ left: `${percent(val)}%` }}
          >
            {val}
          </span>
        ))}
      </div>
      <span className="text-[9px] font-mono opacity-70">{unit}</span>
    </div>
  );
}

function RadarMap({ data, mode, layerType, mapTheme, resetCounter, progress }: RadarMapProps) {
  // Tracked by time, not position: earlier frames are added in front while the map is showing.
  const [currentTime, setCurrentTime] = useState<string | null>(null);
  const foundIndex = data.frames.findIndex((frame) => frame.timestamp === currentTime);
  const currentIndex = foundIndex === -1 ? data.frames.length - 1 : foundIndex;
  const framesRef = useRef(data.frames);
  framesRef.current = data.frames;
  const setCurrentIndex = (next: number | ((index: number) => number)) =>
    setCurrentTime((time) => {
      const frames = framesRef.current;
      const found = frames.findIndex((frame) => frame.timestamp === time);
      const index = typeof next === 'function' ? next(found === -1 ? frames.length - 1 : found) : next;
      return frames[index]?.timestamp ?? null;
    });
  const [isPlaying, setIsPlaying] = useState(true);
  const [speed, setSpeed] = useState(500);
  const [opacity, setOpacity] = useState(80);

  useEffect(() => {
    if (mode === 'latest') {
      setCurrentIndex(data.frames.length - 1);
      setIsPlaying(false);
    }
  }, [mode, data.frames.length]);

  useEffect(() => {
    let interval: any;
    if (isPlaying && mode === 'loop' && data.frames.length > 0) {
      interval = setInterval(() => {
        setCurrentIndex((prev) => (prev + 1) % data.frames.length);
      }, speed);
    }
    return () => clearInterval(interval);
  }, [isPlaying, speed, data.frames.length, mode]);

  const currentFrame = data.frames[currentIndex];
  
  // Calculate max bounds (roughly 500km around station)
  // Memoized so that new frames don't move the map back to its starting view.
  const maxBounds = useMemo<L.LatLngBoundsExpression>(
    () => [
      [data.stationCoords[0] - 5, data.stationCoords[1] - 5],
      [data.stationCoords[0] + 5, data.stationCoords[1] + 5],
    ],
    [data.stationCoords]
  );

  // CARTO stamps "API key required" on tiles requested without a key, so with no key we
  // leave the background map out and show the radar alone.
  const cartoKey = import.meta.env.VITE_CARTO_KEY?.trim();
  const tileUrl = cartoKey
    ? `https://basemaps.cartocdn.com/rastertiles/${mapTheme}_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoKey)}`
    : null;

  return (
    <div className="w-full h-full flex flex-col">
      <div className="bg-[#141414] border-b border-[#E4E3E0]/10 p-3 flex flex-wrap items-center justify-between shrink-0 gap-4">
        {/* Left: Current Frame */}
        <div className="flex items-center gap-4 w-40">
          {currentFrame ? (
            <div className="flex flex-col">
              <p className="text-[10px] font-mono text-[#E4E3E0]/50 uppercase tracking-widest">Current Frame</p>
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-bold text-[#E4E3E0] tabular-nums">{new Date(currentFrame.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
              </div>
            </div>
          ) : (
            <div className="text-[#E4E3E0]/50 text-sm">No frame data</div>
          )}
        </div>

        {/* Center: Player Controls */}
        {mode === 'loop' && (
          <div className="flex items-center gap-4 bg-[#E4E3E0]/5 px-4 py-1.5 rounded-full">
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" onClick={() => setSpeed(s => Math.min(2000, s + 100))} className="h-6 w-6 text-[#E4E3E0] hover:bg-white/10">
                <Rewind className="w-3 h-3" />
              </Button>
              <span className="text-[10px] font-mono text-[#E4E3E0] w-10 text-center">
                {Math.round(1000/speed)} FPS
              </span>
              <Button variant="ghost" size="icon" onClick={() => setSpeed(s => Math.max(100, s - 100))} className="h-6 w-6 text-[#E4E3E0] hover:bg-white/10">
                <FastForward className="w-3 h-3" />
              </Button>
            </div>

            <div className="h-3 w-[1px] bg-white/10" />

            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" onClick={() => { setIsPlaying(false); setCurrentIndex(p => (p - 1 + data.frames.length) % data.frames.length); }} className="h-6 w-6 text-[#E4E3E0] hover:bg-white/10">
                <ChevronLeft className="w-3 h-3" />
              </Button>
              <Button variant="ghost" size="icon" onClick={() => setIsPlaying(!isPlaying)} className="h-8 w-8 text-[#141414] bg-[#E4E3E0] hover:bg-white rounded-full">
                {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
              </Button>
              <Button variant="ghost" size="icon" onClick={() => { setIsPlaying(false); setCurrentIndex(p => (p + 1) % data.frames.length); }} className="h-6 w-6 text-[#E4E3E0] hover:bg-white/10">
                <ChevronRight className="w-3 h-3" />
              </Button>
            </div>

            <div className="h-3 w-[1px] bg-white/10" />

            <div className="flex flex-col gap-1 w-32">
              <input 
                type="range" 
                min="0" 
                max={Math.max(0, data.frames.length - 1)} 
                value={currentIndex} 
                onChange={(e) => {
                  setIsPlaying(false);
                  setCurrentIndex(parseInt(e.target.value));
                }}
                className="w-full h-1 bg-white/20 accent-[#E4E3E0] appearance-none cursor-pointer"
              />
              <div className="flex justify-between text-[8px] font-mono text-[#E4E3E0]/50 uppercase">
                <span>{data.frames.length > 0 ? new Date(data.frames[0].timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--:--'}</span>
                <span>{currentIndex + 1}/{Math.max(1, data.frames.length)}</span>
                <span>{data.frames.length > 0 ? new Date(data.frames[data.frames.length - 1].timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--:--'}</span>
              </div>
            </div>
          </div>
        )}

        {/* Right: Opacity Slider */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono text-[#E4E3E0]/50 uppercase">Opacity</span>
          <input 
            type="range" 
            min="0" 
            max="100" 
            value={opacity} 
            onChange={(e) => setOpacity(parseInt(e.target.value))}
            className="w-24 h-1 bg-white/20 accent-[#E4E3E0] appearance-none cursor-pointer"
          />
          <span className="text-[10px] font-mono text-[#E4E3E0] w-6 text-right">{opacity}%</span>
        </div>
      </div>

      <div className="flex-1 bg-[#141414] relative">
        <style>{`
          .radar-overlay {
            image-rendering: pixelated;
            image-rendering: crisp-edges;
          }
        `}</style>
        <MapContainer 
          center={data.stationCoords} 
          zoom={8} 
          className="w-full h-full"
          zoomControl={true}
          minZoom={7}
          maxZoom={12}
        >
          {tileUrl && (
            <TileLayer
              url={tileUrl}
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
            />
          )}
          <MapController center={data.stationCoords} bounds={maxBounds} resetCounter={resetCounter} />
          
          {currentFrame && currentFrame[layerType] && (
            <ImageOverlay
              url={currentFrame[layerType]}
              bounds={currentFrame.bounds}
              opacity={opacity / 100}
              interactive={true}
              className="radar-overlay"
            />
          )}
          
          <Marker position={data.stationCoords}>
            <div className="bg-white/20 p-2 rounded-full animate-ping" />
          </Marker>
        </MapContainer>
        {progress && (
          <div className="absolute bottom-3 left-3 z-[1000]">
            <LoadingStrip detail={`Earlier scans, ${progress.loaded} of ${progress.total}`} />
          </div>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [location, setLocation] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [radarData, setRadarData] = useState<RadarData | null>(null);
  const [analysis, setAnalysis] = useState<string | null>(null);
  const [resolvedLocation, setResolvedLocation] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'loop' | 'latest'>('loop');
  const [layerType, setLayerType] = useState<'reflectivity' | 'velocity' | 'spectralWidth'>('reflectivity');
  const [mapTheme, setMapTheme] = useState<'dark' | 'light'>('dark');
  const [resetCounter, setResetCounter] = useState(0);
  const [hasApiKey, setHasApiKey] = useState(() => !!getStoredApiKey());

  const [loadingDetail, setLoadingDetail] = useState('');
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<AbortController | null>(null);
  const activeQuery = useRef('');
  const [example, setExample] = useState<{ title: string; analysisBy: string } | null>(null);

  // A new search stops the one before it, including frames still on their way.
  const startOver = (query: string) => {
    searchRef.current?.abort();
    const search = new AbortController();
    searchRef.current = search;
    activeQuery.current = query;

    setLoading(true);
    setError(null);
    setNotice(null);
    setProgress(null);
    setRadarData(null);
    setAnalysis(null);
    setResolvedLocation(null);
    setExample(null);
    return search.signal;
  };

  // A past storm saved with the app, for visitors without a Gemini key.
  const openExample = async () => {
    const signal = startOver('');
    setLoadingDetail('Opening the example storm');
    try {
      const saved = await loadExample(signal);
      const { stationId, stationName, stationCoords } = saved;
      let { frames } = saved;
      const show = () => setRadarData({ frames, stationId, stationName, stationCoords });
      setResolvedLocation(`${stationName} (${stationId})`);
      setExample({ title: saved.title, analysisBy: saved.analysisBy });
      setAnalysis(saved.analysis);
      show();
      setLoading(false);

      // Earlier scans come from the public archive. The example still works if they don't load.
      const wanted = 10;
      if (frames.length >= wanted) return;
      setProgress({ loaded: frames.length, total: wanted });
      const list = await listRadarScans(stationId, signal, saved.scan);
      const total = Math.min(wanted, list.scans.length);
      for (const scan of list.scans) {
        if (frames.length >= total) break;
        if (scan === saved.scan) continue;
        const frame = await loadRadarFrame(scan, null, signal);
        if (signal.aborted) return;
        if (!frame || frames.some((f) => f.timestamp === frame.timestamp)) continue;
        frames = [...frames, frame].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        show();
        setProgress({ loaded: frames.length, total });
      }
    } catch (err) {
      if (signal.aborted) return;
      console.error('Example Error:', err);
      setRadarData((data) => {
        if (!data) setError('The example could not be opened. Please try again.');
        else setNotice('Some earlier scans could not be loaded, so the loop is shorter.');
        return data;
      });
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setProgress(null);
      }
    }
  };

  // Lets other sites link straight to the example: /?example
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has('example')) openExample();
    return () => searchRef.current?.abort();
  }, []);

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const query = location.trim();
    if (!query) return;
    if (loading && query === activeQuery.current) return; // a double click shouldn't start over
    const signal = startOver(query);

    try {
      let stationId: string;
      let resolvedName: string;
      let userLocation: { name: string; lat: number; lon: number } | null = null;

      const exactStation = stationMap.get(query.toUpperCase());
      if (exactStation) {
        stationId = exactStation.icao;
        resolvedName = `${exactStation.name} (${exactStation.icao})`;
      } else {
        setLoadingDetail(`Looking up ${query}`);
        const place = await geocodeLocation(query, signal);
        resolvedName = place.resolvedName;
        userLocation = { name: resolvedName, lat: place.lat, lon: place.lon };
        setLoadingDetail(`Finding the radar nearest ${resolvedName}`);
        const nearest = await getNearestStation(place.lat, place.lon, signal);
        stationId = nearest.station?.id?.split('/').pop() || nearest.station?.properties?.stationId;
      }
      setResolvedLocation(resolvedName);

      setLoadingDetail(`Finding the latest scans from ${stationId}`);
      const list = await listRadarScans(stationId, signal);
      const total = Math.min(list.maxFrames, list.scans.length);
      setLoadingDetail(`Downloading and drawing the newest scan from ${list.stationName} (${list.stationId})`);

      const { stationName, stationCoords } = list;
      let frames: RadarFrame[] = [];
      let analysisStarted = false;
      let failures = 0;
      const current = (): RadarData => ({ frames, stationId: list.stationId, stationName, stationCoords });

      // Runs alongside the remaining downloads.
      const startAnalysis = async () => {
        analysisStarted = true;
        try {
          const text = await analyzeRadarData(current(), userLocation, signal);
          if (!signal.aborted) setAnalysis(text);
        } catch (aiErr: any) {
          if (signal.aborted) return;
          console.error('Analysis Error:', aiErr);
          setAnalysis(
            aiErr.response?.data?.error ||
              'Meteorological analysis is currently unavailable. Please try again later.'
          );
        }
      };

      for (const scan of list.scans) {
        if (frames.length >= total) break;
        // The newest frame and the third are the pair the analysis compares.
        const role = frames.length === 0 ? 'latest' : frames.length === 2 ? 'earlier' : null;
        try {
          const frame = await loadRadarFrame(scan, role, signal);
          if (signal.aborted) return;
          failures = 0;
          if (!frame) continue;
          frames = [...frames, frame].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        } catch (frameErr) {
          if (signal.aborted) return;
          failures += 1;
          console.error('Frame Error:', frameErr);
          if (failures < 3) continue;
          if (frames.length === 0) throw frameErr;
          break;
        }

        setRadarData(current());
        setLoading(false);
        setProgress(frames.length < total ? { loaded: frames.length, total } : null);
        // Without a key there is nothing to wait for; the server replies with how to add one.
        if (!analysisStarted && (role === 'earlier' || !getStoredApiKey())) startAnalysis();
      }

      if (frames.length === 0) throw new Error(`No usable radar scans found for ${list.stationId}. Try another station.`);
      setProgress(null);
      if (frames.length < total) setNotice(`Showing ${frames.length} of ${total} scans. The others could not be loaded.`);
      if (!analysisStarted) startAnalysis();
    } catch (err: any) {
      if (signal.aborted) return;
      console.error('Search Error:', err);
      const status = err.response?.status;
      if (status === 502 || status === 503 || status === 504) {
        setError('The radar server stopped responding before it finished. It restarts by itself, so wait a minute and try again.');
      } else {
        setError(err.response?.data?.error || err.message || 'An unexpected error occurred.');
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setProgress(null);
      }
    }
  };

  return (
    <div className="min-h-screen bg-[#E4E3E0] text-[#141414] font-sans selection:bg-[#141414] selection:text-[#E4E3E0]">
      <header className="border-b border-[#141414] p-6 flex flex-col gap-6">
        <div className="flex flex-col md:flex-row justify-between items-center gap-4">
          <div>
            <h1 className="text-3xl font-black uppercase tracking-tighter flex items-center gap-2">
              <Wind className="w-8 h-8" />
              NEXRAD Radar Pro
            </h1>
            <p className="text-xs font-mono opacity-60 uppercase tracking-widest">Advanced Meteorological Analysis System</p>
          </div>

          <form onSubmit={handleSearch} className="flex w-full md:w-auto gap-2">
            <div className="relative flex-1 md:w-80">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 opacity-40" />
              <Input
                placeholder="Enter Zip, City, or Station (e.g. KINX)..."
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                className="pl-10 bg-transparent border-[#141414] rounded-none focus-visible:ring-0 focus-visible:border-b-2"
              />
            </div>
            <Button
              type="submit"
              aria-label="Analyze"
              className="bg-[#141414] text-[#E4E3E0] rounded-none hover:bg-[#141414]/90 px-8 uppercase font-bold tracking-tight"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Analyze'}
            </Button>
          </form>
        </div>

        <ApiKeySettings onKeyChange={setHasApiKey} />
      </header>

      <main className="p-6 max-w-7xl mx-auto">
        <AnimatePresence mode="wait">
          {!radarData && !loading && !error && (
            <motion.div 
              key="initial-state"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="flex flex-col items-center justify-center py-32 text-center"
            >
              <div className="w-24 h-24 border-2 border-[#141414] rounded-full flex items-center justify-center mb-6 animate-pulse">
                <CloudRain className="w-12 h-12" />
              </div>
              <h2 className="text-2xl font-bold uppercase tracking-tight mb-2">Ready for Analysis</h2>
              <p className="text-sm font-mono opacity-60 max-w-md">
                Enter a US location or NEXRAD station ID (e.g. KINX) to fetch real-time Level II radar data and generate AI-powered storm tracking insights.
              </p>
              {!hasApiKey && (
                <p className="text-xs font-mono text-amber-800 bg-amber-50 border border-amber-200 px-4 py-2 mt-4 max-w-md">
                  Station IDs (e.g. KINX) work without a Gemini API key. City and ZIP searches and AI analysis need one.
                </p>
              )}
              <Button variant="outline" onClick={openExample} className="mt-6 h-10 px-6 rounded-none border-[#141414] uppercase font-bold tracking-tight">
                See an example, no key needed
              </Button>
            </motion.div>
          )}

          {loading && !radarData && (
            <motion.div 
              key="loading-state"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            >
              <LoadingClouds detail={loadingDetail} />
            </motion.div>
          )}

          {error && (
            <motion.div 
              key="error-state"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="bg-red-50 border border-red-200 p-6 flex items-start gap-4"
            >
              <AlertTriangle className="w-6 h-6 text-red-600 shrink-0" />
              <div>
                <h3 className="font-bold text-red-900 uppercase tracking-tight">System Error</h3>
                <p className="text-sm text-red-700 font-mono">{error}</p>
                <Button variant="outline" onClick={() => handleSearch()} className="mt-4 border-red-200 text-red-700 hover:bg-red-100">
                  Retry Analysis
                </Button>
              </div>
            </motion.div>
          )}

          {radarData && (
            <motion.div 
              key="results-state"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="grid grid-cols-1 lg:grid-cols-3 gap-6"
            >
              {example && (
                <p className="lg:col-span-3 border border-[#141414] px-4 py-3 text-sm">
                  <strong>Example: {example.title}.</strong> This is a past storm, not current weather. Search above for live radar.
                </p>
              )}
              <div className="lg:col-span-2 space-y-6">
                <Card className="bg-transparent border-[#141414] rounded-none shadow-none overflow-hidden h-[700px] flex flex-col">
                  <CardHeader className="border-b border-[#141414] py-3 px-4 flex flex-col gap-4">
                    <div className="flex items-center justify-between mb-2">
                      <CardTitle className="text-sm font-mono uppercase tracking-widest flex items-center gap-2">
                        <Layers className="w-3 h-3" />
                        Interactive Radar Map
                      </CardTitle>
                      <Badge variant="outline" className="border-[#141414] rounded-none font-mono text-[10px] ml-4">
                        LEVEL II DATA
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-4 border-t border-[#141414]/10 pt-3">
                      <Tabs value={viewMode} onValueChange={(v: any) => setViewMode(v)} className="w-auto">
                        <TabsList className="bg-[#141414] rounded-none h-8 p-0.5">
                          <TabsTrigger value="loop" className="rounded-none h-7 text-[10px] uppercase font-bold text-[#E4E3E0] hover:text-white data-active:bg-[#E4E3E0] data-active:text-[#141414]">Loop</TabsTrigger>
                          <TabsTrigger value="latest" className="rounded-none h-7 text-[10px] uppercase font-bold text-[#E4E3E0] hover:text-white data-active:bg-[#E4E3E0] data-active:text-[#141414]">Latest</TabsTrigger>
                        </TabsList>
                      </Tabs>

                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-mono uppercase opacity-50">Layer:</span>
                        <Select value={layerType} onValueChange={(v: any) => setLayerType(v)}>
                          <SelectTrigger className="w-40 bg-transparent border-[#141414] rounded-none h-8 text-[10px] uppercase font-bold">
                            <SelectValue placeholder="Layer" />
                          </SelectTrigger>
                          <SelectContent className="bg-[#E4E3E0] text-[#141414] border-[#141414] rounded-none z-[9999]">
                            <SelectItem value="reflectivity">Reflectivity</SelectItem>
                            <SelectItem value="velocity">Velocity</SelectItem>
                            <SelectItem value="spectralWidth">Spectrum Width</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-mono uppercase opacity-50">Theme:</span>
                        <Button 
                          variant="outline" 
                          size="sm" 
                          onClick={() => setMapTheme(mapTheme === 'dark' ? 'light' : 'dark')}
                          className="h-8 rounded-none border-[#141414] text-[10px] uppercase font-bold"
                        >
                          {mapTheme === 'dark' ? 'Dark' : 'Light'}
                        </Button>
                      </div>

                      <ColorScale type={layerType} />

                      <Button 
                        variant="outline" 
                        size="sm" 
                        onClick={() => setResetCounter(c => c + 1)}
                        className="h-8 rounded-none border-[#141414] text-[10px] uppercase font-bold ml-auto"
                      >
                        Reset View
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="p-0 flex-1">
                    <RadarMap 
                      data={radarData} 
                      mode={viewMode} 
                      layerType={layerType} 
                      mapTheme={mapTheme} 
                      resetCounter={resetCounter}
                      progress={progress}
                    />
                  </CardContent>
                </Card>

                {notice && <p className="text-sm font-mono" role="status">{notice}</p>}

                <Card className="bg-transparent border-[#141414] rounded-none shadow-none">
                  <CardHeader className="border-b border-[#141414] py-3 px-4">
                    <CardTitle className="text-sm font-mono uppercase tracking-widest flex items-center gap-2">
                      <Info className="w-3 h-3" />
                      Station Metadata
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="p-0">
                    <div className="grid grid-cols-2 md:grid-cols-4 divide-x divide-[#141414]">
                      <div className="p-4">
                        <p className="text-[10px] font-mono opacity-50 uppercase mb-1">Location</p>
                        <p className="text-sm font-bold uppercase truncate">{resolvedLocation}</p>
                      </div>
                      <div className="p-4">
                        <p className="text-[10px] font-mono opacity-50 uppercase mb-1">Station</p>
                        <p className="text-sm font-bold uppercase truncate">{radarData.stationName} ({radarData.stationId})</p>
                      </div>
                      <div className="p-4">
                        <p className="text-[10px] font-mono opacity-50 uppercase mb-1">Coordinates</p>
                        <p className="text-sm font-bold uppercase">{radarData.stationCoords[0].toFixed(4)}°, {radarData.stationCoords[1].toFixed(4)}°</p>
                      </div>
                      <div className="p-4">
                        <p className="text-[10px] font-mono opacity-50 uppercase mb-1">Latest</p>
                        <p className="text-sm font-bold uppercase">
                          {radarData.frames.length > 0 
                            ? new Date(radarData.frames[radarData.frames.length - 1].timestamp).toLocaleTimeString() 
                            : 'N/A'}
                        </p>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </div>

              <div className="space-y-6">
                <Card className="bg-transparent border-[#141414] rounded-none shadow-none h-full flex flex-col">
                  <CardHeader className="border-b border-[#141414] py-3 px-4">
                    <CardTitle className="text-sm font-mono uppercase tracking-widest flex items-center gap-2">
                      <Wind className="w-3 h-3" />
                      Meteorological Analysis
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="p-0 flex-1">
                    <ScrollArea className="h-[700px]">
                      <div className="p-6">
                        {!analysis ? (
                          <LoadingClouds
                            size="small"
                            detail={
                              progress && radarData.frames.length < 3
                                ? 'Getting earlier scans, so the analysis can compare movement'
                                : 'Gemini is reading the radar'
                            }
                          />
                        ) : (
                          <div className="prose prose-sm font-sans text-[#141414] max-w-none prose-headings:uppercase prose-headings:tracking-tight prose-headings:font-bold prose-p:leading-relaxed prose-li:leading-relaxed prose-strong:font-bold prose-hr:border-[#141414]/10">
                            {example && (
                              <p className="border-b border-[#141414]/20 pb-4">
                                <strong>Saved analysis, written by {example.analysisBy}.</strong> Live searches are analyzed by Gemini, using your own API key.
                              </p>
                            )}
                            <ReactMarkdown>{analysis}</ReactMarkdown>
                            {!example && !hasApiKey && (
                              <Button variant="outline" onClick={openExample} className="mt-2 h-10 px-4 rounded-none border-[#141414] uppercase font-bold tracking-tight">
                                See an example analysis
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </ScrollArea>
                  </CardContent>
                </Card>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <footer className="mt-auto border-t border-[#141414] p-6 text-center">
        <p className="text-[10px] font-mono opacity-40 uppercase tracking-[0.2em]">
          Data Source: AWS S3 (NEXRAD Level II) • Powered by Google Gemini
        </p>
      </footer>
    </div>
  );
}
