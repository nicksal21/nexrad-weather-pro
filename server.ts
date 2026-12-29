import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import axios from 'axios';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { XMLParser } from 'fast-xml-parser';
import { Level2Radar } from 'nexrad-level-2-data';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import { NEXRAD_STATIONS } from './src/stations.js';
import { BR_TABLE, BV_TABLE, SW_TABLE } from './src/colorTables.js';
import { basemapSvg, nearbyCounties, distanceAndBearing } from './src/basemap.js';
import { analysisPrompt, summarizeSweep } from './src/analysis.js';

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const isRenderDeploy = process.env.RENDER === 'true';
// K_SERVICE is set by Google Cloud Run, which hosts the published AI Studio app.
const isLowMemoryMode = isRenderDeploy || !!process.env.K_SERVICE || process.env.RADAR_LOW_MEMORY === 'true';
const PORT = Number(process.env.PORT) || 3000;
const RADAR_IMAGE_SIZE = Number(process.env.RADAR_IMAGE_SIZE) || (isLowMemoryMode ? 384 : 2048);
const RADAR_MAX_FRAMES = Number(process.env.RADAR_MAX_FRAMES) || 10;
const RADAR_DOWNLOAD_TIMEOUT_MS = Number(process.env.RADAR_DOWNLOAD_TIMEOUT_MS) || 45000;
const RADAR_MAX_FILE_BYTES = Number(process.env.RADAR_MAX_FILE_BYTES) || (isLowMemoryMode ? 40 * 1024 * 1024 : 100 * 1024 * 1024);
const RADAR_RADIAL_STRIDE = Number(process.env.RADAR_RADIAL_STRIDE) || (isLowMemoryMode ? 2 : 1);
const RADAR_INCLUDE_SPECTRAL_WIDTH = process.env.RADAR_INCLUDE_SPECTRAL_WIDTH !== undefined
  ? process.env.RADAR_INCLUDE_SPECTRAL_WIDTH === 'true'
  : !isLowMemoryMode;
// Images sent for AI analysis, with borders drawn in.
const ANALYSIS_IMAGE_SIZE = isLowMemoryMode ? 768 : 1024;
const RANGE_KM = 250;
const KNOTS_PER_MPS = 1.94384;

app.use(cors());
app.use(express.json({ limit: '25mb' }));

// Visitors bring their own Gemini key. It arrives with each request, is used for that request
// only, and must never be stored, logged, or replaced by a key of ours.
function getGeminiClient(req: express.Request): GoogleGenAI | null {
  const apiKey = req.get('x-gemini-key')?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function sendGeminiError(res: express.Response, error: any, fallback: string) {
  const status = typeof error?.status === 'number' ? error.status : 500;
  console.error('[ERROR] Gemini request failed with status', status);
  const message = String(error?.message ?? '');
  if (status === 401 || status === 403 || /api key/i.test(message)) {
    return res.status(401).json({ error: 'Gemini rejected your API key. Check the key and save it again.' });
  }
  if (status === 429) {
    return res.status(429).json({ error: 'Your Gemini key has reached its usage limit. Try again later.' });
  }
  return res.status(500).json({ error: fallback });
}

function extractPngBase64(dataUrl: unknown): string | null {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) return null;
  const trimmed = dataUrl.trim();
  const prefix = 'data:image/png;base64,';
  const base64 = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) return null;
  return base64;
}

// Temporary directory for processing
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR);
}

// Helper: Calculate distance between two coordinates
function getDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371; // Radius of the earth in km
  const dLat = deg2rad(lat2 - lat1);
  const dLon = deg2rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function deg2rad(deg: number) {
  return deg * (Math.PI / 180);
}

function interpolateColor(val: number, table: any[]): [number, number, number, number] {
  const isAscending = table[0].val < table[table.length - 1].val;
  
  if (isAscending) {
    if (val <= table[0].val) return table[0].c1 as any;
    if (val >= table[table.length - 1].val) return (table[table.length - 1].c2 || table[table.length - 1].c1) as any;
    
    for (let i = 0; i < table.length - 1; i++) {
      const v1 = table[i].val;
      const v2 = table[i+1].val;
      if (val >= v1 && val < v2) {
        const c1 = table[i].c1;
        const c2 = table[i].c2 || table[i+1].c1;
        const ratio = (val - v1) / (v2 - v1);
        return [
          Math.round(c1[0] + (c2[0] - c1[0]) * ratio),
          Math.round(c1[1] + (c2[1] - c1[1]) * ratio),
          Math.round(c1[2] + (c2[2] - c1[2]) * ratio),
          Math.round(c1[3] + (c2[3] - c1[3]) * ratio)
        ];
      }
    }
  } else {
    // Descending
    if (val >= table[0].val) return table[0].c1 as any;
    if (val <= table[table.length - 1].val) return (table[table.length - 1].c2 || table[table.length - 1].c1) as any;
    
    for (let i = 0; i < table.length - 1; i++) {
      const v1 = table[i].val;
      const v2 = table[i+1].val;
      if (val <= v1 && val > v2) {
        const c1 = table[i].c1;
        const c2 = table[i].c2 || table[i+1].c1;
        const ratio = (v1 - val) / (v1 - v2);
        return [
          Math.round(c1[0] + (c2[0] - c1[0]) * ratio),
          Math.round(c1[1] + (c2[1] - c1[1]) * ratio),
          Math.round(c1[2] + (c2[2] - c1[2]) * ratio),
          Math.round(c1[3] + (c2[3] - c1[3]) * ratio)
        ];
      }
    }
  }
  return [0, 0, 0, 0];
}

// Color scales
function getRefColor(val: number): [number, number, number, number] {
  return interpolateColor(val, BR_TABLE);
}

function getVelColor(val: number): [number, number, number, number] {
  return interpolateColor(val, BV_TABLE);
}

function getSWColor(val: number): [number, number, number, number] {
  return interpolateColor(val, SW_TABLE);
}

// Image generation
async function generateRadarImage(
  radials: any[],
  type: 'reflect' | 'velocity' | 'spectrum',
  size: number = RADAR_IMAGE_SIZE,
  rangeKm: number = 250,
  mapCoords?: [number, number]
) {
  const validRadials = radials.filter(r => r[type]);
  if (validRadials.length === 0) return null;

  const buffer = Buffer.alloc(size * size * 4);
  const center = size / 2;
  const pixelsPerKm = center / rangeKm;

  validRadials.sort((a, b) => a.azimuth - b.azimuth);
  const sortedRadials = validRadials;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - center;
      const dy = center - y;
      const r = Math.sqrt(dx * dx + dy * dy) / pixelsPerKm;
      
      if (r > rangeKm) continue;

      let theta = (Math.atan2(dx, dy) * 180) / Math.PI;
      if (theta < 0) theta += 360;

      let low = 0;
      let high = sortedRadials.length - 1;
      let radialIdx = 0;
      
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        if (sortedRadials[mid].azimuth < theta) {
          low = mid + 1;
        } else {
          high = mid - 1;
          radialIdx = mid;
        }
      }
      
      const radial = sortedRadials[radialIdx];
      if (!radial) continue;

      const data = radial[type];
      // Data starts at first_gate, about 2 km out, not at the radar itself.
      const binIdx = Math.round((r - data.first_gate) / data.gate_size);
      
      if (binIdx >= 0 && binIdx < data.moment_data.length) {
        const val = data.moment_data[binIdx];
        if (val === null || val === undefined) continue;

        let color: [number, number, number, number];
        if (type === 'reflect') color = getRefColor(val);
        else if (type === 'velocity') color = getVelColor(val * KNOTS_PER_MPS);
        else color = getSWColor(val * KNOTS_PER_MPS);

        const offset = (y * size + x) * 4;
        buffer[offset] = color[0];
        buffer[offset + 1] = color[1];
        buffer[offset + 2] = color[2];
        buffer[offset + 3] = color[3];
      }
    }
  }

  let image = sharp(buffer, { raw: { width: size, height: size, channels: 4 } });

  if (mapCoords) {
    const svgOverlay = Buffer.from(basemapSvg(mapCoords, size, rangeKm));

    const background = await sharp({
      create: {
        width: size,
        height: size,
        channels: 4,
        background: { r: 228, g: 227, b: 224, alpha: 1 },
      },
    }).png().toBuffer();

    image = sharp(background).composite([
      { input: buffer, raw: { width: size, height: size, channels: 4 } },
      { input: svgOverlay },
    ]);
  }

  return image.png().toBuffer();
}

function slimRadial(record: any) {
  const slim: any = { azimuth: record.azimuth };
  for (const type of ['reflect', 'velocity', 'spectrum'] as const) {
    const moment = record[type];
    if (moment) {
      slim[type] = {
        first_gate: moment.first_gate,
        gate_size: moment.gate_size,
        moment_data: moment.moment_data,
      };
    }
  }
  return slim;
}

const ARCHIVE_HEADER_BYTES = 24;

// Level II dates count January 1, 1970 as day 1, not day 0.
function scanTime(day: number, mseconds: number) {
  return (day - 1) * 86400000 + mseconds;
}

// A Level II archive is a 24-byte header, then bzip2 blocks that each start with a 4-byte length.
function* archiveBlocks(archive: Buffer) {
  let pos = ARCHIVE_HEADER_BYTES;
  while (pos + 4 <= archive.length) {
    const end = pos + 4 + Math.abs(archive.readInt32BE(pos));
    if (end > archive.length) return; // incomplete final block
    yield archive.subarray(pos, end);
    pos = end;
  }
}

// Reads blocks only until the lowest tilt is complete, because that is all we draw. Parsing the
// whole archive at once needs several hundred MB and crashes a 512 MB server.
//
// NEXRAD radars scan the lowest tilt twice. The first sweep sees rain at full range. The second
// measures wind, but leaves a blind ring in the rain data, so rain comes from the first and wind
// from the second. Radars that do both in one sweep work too.
function readLowestSweep(archive: Buffer) {
  const isBlockCompressed = archive.toString('latin1', ARCHIVE_HEADER_BYTES + 4, ARCHIVE_HEADER_BYTES + 7) === 'BZh';
  if (!isBlockCompressed) return readLowestTilt(archive); // older archives can't be read in blocks

  type Sweep = { elevNum: number; angle: number; mseconds: number; radials: any[] };
  let rain: Sweep | null = null;
  let current: Sweep | null = null;
  const has = (sweep: Sweep | null, type: string) => !!sweep?.radials.some((radial) => radial[type]);
  const hasWind = (sweep: Sweep | null) => has(sweep, 'velocity') && has(sweep, 'spectrum');

  let complete = false;

  scan: for (const block of archiveBlocks(archive)) {
    const parsed = new Level2Radar(block, { logger: false });

    for (const elevNum of parsed.listElevations()) {
      if (current?.elevNum !== elevNum) {
        if (!rain && has(current, 'reflect')) rain = current;
        if (rain && hasWind(current)) {
          complete = true;
          break scan;
        }
        current = { elevNum, angle: 0, mseconds: 0, radials: [] };
      }
      for (const { record } of parsed.data[elevNum] as any[]) {
        if (current!.radials.length === 0) {
          current!.angle = Math.round(record.elevation_angle * 10) / 10;
          current!.mseconds = record.mseconds;
        }
        current!.radials.push(slimRadial(record));
      }
    }
  }

  const wind = hasWind(current) ? current! : null;
  if (!rain && has(current, 'reflect')) rain = current;
  if (!rain || !wind) return null;
  // Only pair sweeps from the same tilt.
  if (Math.abs(rain.angle - wind.angle) > 0.3) {
    if (!has(wind, 'reflect')) return null;
    rain = wind;
  }

  const thin = (radials: any[]) => radials.filter((_, index) => index % RADAR_RADIAL_STRIDE === 0);
  const radials = [
    ...thin(rain.radials).map(({ azimuth, reflect }) => ({ azimuth, reflect })),
    ...thin(wind.radials).map(({ azimuth, velocity, spectrum }) => ({ azimuth, velocity, spectrum })),
  ];
  return { angle: rain.angle, radials, timestamp: scanTime(archive.readUInt32BE(12), rain.mseconds), complete };
}

// Fallback for older archives: parses everything, so it needs far more memory.
function readLowestTilt(archive: Buffer) {
  const nexradData = new Level2Radar(archive);
  const elevGroups = new Map<number, number[]>();
  for (const elevNum of nexradData.listElevations()) {
    const radials = nexradData.data[elevNum];
    if (!radials || radials.length === 0) continue;
    const angle = Math.round(radials[0].record.elevation_angle * 10) / 10;
    if (!elevGroups.has(angle)) elevGroups.set(angle, []);
    elevGroups.get(angle)!.push(elevNum);
  }

  for (const [angle, elevNums] of Array.from(elevGroups.entries()).sort((a, b) => a[0] - b[0])) {
    const radials = elevNums.flatMap((e) => nexradData.data[e].map((r: any) => r.record));
    if (['reflect', 'velocity', 'spectrum'].every((type) => radials.some((r: any) => r[type]))) {
      const timestamp = scanTime(nexradData.header.modified_julian_date, radials[0].mseconds ?? 0);
      return { angle, radials, timestamp, complete: true };
    }
  }
  return null;
}

async function listScans(stationId: string, date: Date): Promise<any[]> {
  const [year, month, day] = date.toISOString().slice(0, 10).split('-');
  const s3Url = `https://unidata-nexrad-level2.s3.amazonaws.com/?list-type=2&prefix=${year}/${month}/${day}/${stationId}/`;
  console.log(`[DEBUG] Listing S3 files: ${s3Url}`);
  const listResponse = await axios.get(s3Url);
  const contents = new XMLParser().parse(listResponse.data).ListBucketResult?.Contents;
  if (!contents) return [];
  return Array.isArray(contents) ? contents : [contents];
}

function selectProcessableFiles(contents: any[]) {
  const dataFiles = contents
    .filter((f: any) => f.Key && !f.Key.endsWith('_MDM'))
    .sort((a: any, b: any) => b.Key.localeCompare(a.Key));

  if (!isLowMemoryMode) return dataFiles;

  const withinLimit = dataFiles.filter((f: any) => !f.Size || Number(f.Size) <= RADAR_MAX_FILE_BYTES);
  if (withinLimit.length > 0) return withinLimit;

  console.warn(`[WARN] No files under ${Math.round(RADAR_MAX_FILE_BYTES / (1024 * 1024))}MB; using smallest available scans`);
  return [...dataFiles]
    .sort((a: any, b: any) => Number(a.Size || 0) - Number(b.Size || 0));
}

// The lowest tilt is at the start of the file, so the first few MB are usually enough.
const FIRST_DOWNLOAD_BYTES = 5 * 1024 * 1024;

async function downloadLowestSweep(fileKey: string) {
  const fileUrl = `https://unidata-nexrad-level2.s3.amazonaws.com/${fileKey}`;
  const download = async (headers: Record<string, string>) => {
    const response = await axios.get(fileUrl, {
      responseType: 'arraybuffer',
      timeout: RADAR_DOWNLOAD_TIMEOUT_MS,
      maxContentLength: RADAR_MAX_FILE_BYTES,
      headers,
    });
    return response.data as Buffer;
  };

  const start = await download({ Range: `bytes=0-${FIRST_DOWNLOAD_BYTES - 1}` });
  const isWholeFile = start.length !== FIRST_DOWNLOAD_BYTES;
  const isBlockCompressed = start.toString('latin1', ARCHIVE_HEADER_BYTES + 4, ARCHIVE_HEADER_BYTES + 7) === 'BZh';
  if (isWholeFile || isBlockCompressed) {
    const scan = readLowestSweep(start);
    if (isWholeFile || scan?.complete) return scan;
  }
  return readLowestSweep(await download({}));
}

// 'latest' and 'earlier' frames also get the images and numbers the AI analysis needs.
type AnalysisRole = 'latest' | 'earlier' | null;

async function processNexradFile(fileKey: string, sLat: number, sLon: number, role: AnalysisRole) {
  const scan = await downloadLowestSweep(fileKey);
  if (!scan || scan.radials.length === 0) {
    console.log(`[DEBUG] No elevation found with all three data types in file ${fileKey}. Skipping.`);
    return null;
  }

  const { radials: radialsAtElev, angle: minElevAngle, timestamp } = scan;
  console.log(`[DEBUG] Using elevation ${minElevAngle} deg (${radialsAtElev.length} radials)`);

  const rangeKm = RANGE_KM;

  const refImg = await generateRadarImage(radialsAtElev, 'reflect', RADAR_IMAGE_SIZE, rangeKm);
  const velImg = await generateRadarImage(radialsAtElev, 'velocity', RADAR_IMAGE_SIZE, rangeKm);
  const swImg = RADAR_INCLUDE_SPECTRAL_WIDTH
    ? await generateRadarImage(radialsAtElev, 'spectrum', RADAR_IMAGE_SIZE, rangeKm)
    : null;

  const mapCoords: [number, number] = [sLat, sLon];
  const refImgMap = role
    ? await generateRadarImage(radialsAtElev, 'reflect', ANALYSIS_IMAGE_SIZE, rangeKm, mapCoords)
    : null;
  const velImgMap = role === 'latest'
    ? await generateRadarImage(radialsAtElev, 'velocity', ANALYSIS_IMAGE_SIZE, rangeKm, mapCoords)
    : null;

  if (!refImg) return null;

  const latDiff = rangeKm / 111.32;
  const lonDiff = rangeKm / (111.32 * Math.cos(deg2rad(sLat)));
  const bounds = [
    [sLat - latDiff, sLon - lonDiff],
    [sLat + latDiff, sLon + lonDiff]
  ];

  return {
    reflectivity: `data:image/png;base64,${refImg.toString('base64')}`,
    velocity: velImg ? `data:image/png;base64,${velImg.toString('base64')}` : null,
    spectralWidth: swImg ? `data:image/png;base64,${swImg.toString('base64')}` : null,
    reflectivityMap: refImgMap ? `data:image/png;base64,${refImgMap.toString('base64')}` : null,
    velocityMap: velImgMap ? `data:image/png;base64,${velImgMap.toString('base64')}` : null,
    bounds,
    elevation: minElevAngle,
    summary: role === 'latest' ? summarizeSweep(radialsAtElev, rangeKm) : null,
    timestamp: new Date(timestamp).toISOString(),
  };
}

function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371; // Radius of the earth in km
  const dLat = deg2rad(lat2 - lat1);
  const dLon = deg2rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// API Routes
app.get('/api/radar/station', async (req, res) => {
  const { lat, lon, query } = req.query;
  
  try {
    // Check if query is a station ID
    if (query && typeof query === 'string' && query.length >= 3 && query.length <= 4) {
      const q = query.toUpperCase();
      const station = NEXRAD_STATIONS.find(s => s.icao === q || s.icao === `K${q}`);
      if (station) {
        return res.json({ 
          station: {
            id: station.icao,
            properties: { name: station.name, id: station.icao },
            geometry: { coordinates: [station.location.lon, station.location.lat] }
          },
          distance: 0 
        });
      }
    }

    if (!lat || !lon) return res.status(400).json({ error: 'Lat/Lon required' });
    const uLat = parseFloat(lat as string);
    const uLon = parseFloat(lon as string);

    // Fetch all stations to find the absolute nearest (including non-K)
    const stationsResponse = await axios.get('https://api.weather.gov/radar/stations', {
      headers: { 'User-Agent': 'NEXRAD-Radar-Pro/1.0' }
    });

    // Prefer full NEXRAD radars. The same list has airport radars (TDWR), which cover less
    // ground and pick up more interference, and wind profilers, which have no scans.
    const allStations = stationsResponse.data.features;
    const nexradOnly = allStations.filter((s: any) => s.properties?.stationType === 'WSR-88D');
    const stations = nexradOnly.length > 0 ? nexradOnly : allStations;
    let nearestStation = null;
    let minDistance = Infinity;

    for (const station of stations) {
      const [sLon, sLat] = station.geometry.coordinates;
      const dist = calculateDistance(uLat, uLon, sLat, sLon);
      if (dist < minDistance) {
        minDistance = dist;
        nearestStation = station;
      }
    }

    if (!nearestStation) throw new Error('No radar station found');

    res.json({ station: nearestStation, distance: minDistance });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/geocode', async (req, res) => {
  const { location } = req.body ?? {};
  if (typeof location !== 'string' || !location.trim() || location.trim().length > 200) {
    return res.status(400).json({ error: 'Please enter a valid location query.' });
  }

  const ai = getGeminiClient(req);
  if (!ai) {
    return res.status(400).json({
      error: 'City and ZIP searches need a Gemini API key. Enter yours above, or search by station ID (e.g. KINX).',
    });
  }

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: `Find the latitude and longitude for the following location: "${location.trim()}". Return the result as JSON with keys: lat, lon, resolvedName.`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            lat: { type: 'number' },
            lon: { type: 'number' },
            resolvedName: { type: 'string' },
          },
          required: ['lat', 'lon', 'resolvedName'],
        },
      },
    });

    const jsonStr = interaction.output_text?.trim();
    if (!jsonStr) {
      return res.status(502).json({ error: 'Unable to resolve coordinates for that location.' });
    }

    const parsed = JSON.parse(jsonStr);
    if (
      typeof parsed.lat !== 'number' ||
      Math.abs(parsed.lat) > 90 ||
      typeof parsed.lon !== 'number' ||
      Math.abs(parsed.lon) > 180 ||
      typeof parsed.resolvedName !== 'string' ||
      !parsed.resolvedName.trim()
    ) {
      return res.status(502).json({ error: 'Invalid location response from geocoding service.' });
    }

    return res.json({
      lat: parsed.lat,
      lon: parsed.lon,
      resolvedName: parsed.resolvedName.trim(),
    });
  } catch (error: any) {
    return sendGeminiError(res, error, 'Failed to resolve location.');
  }
});

app.post('/api/radar/analyze', async (req, res) => {
  const { stationId, userLocation, frames } = req.body ?? {};

  const station = NEXRAD_STATIONS.find((s) => s.icao === stationId);
  if (!station) return res.status(400).json({ error: 'Unknown radar station.' });
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > 2) {
    return res.status(400).json({ error: 'One or two radar frames are required.' });
  }

  // Oldest first; velocity comes from the latest frame only.
  const latest = frames[frames.length - 1];
  const reflectivity = frames.map((f: any) => extractPngBase64(f?.reflectivityMap));
  const times = frames.map((f: any) => new Date(f?.timestamp));
  if (reflectivity.some((image) => !image) || times.some((t) => Number.isNaN(t.getTime()))) {
    return res.status(400).json({ error: 'Valid radar frames are required.' });
  }
  const velocity = latest.velocityMap ? extractPngBase64(latest.velocityMap) : null;

  const ai = getGeminiClient(req);
  if (!ai) {
    return res.status(400).json({ error: 'Add your Gemini API key above to enable AI-powered meteorological analysis.' });
  }

  const origin: [number, number] = [station.location.lat, station.location.lon];
  const hasUserLocation = Number.isFinite(userLocation?.lat) && Number.isFinite(userLocation?.lon);
  const prompt = analysisPrompt({
    stationId: station.icao,
    stationName: `${station.name}, ${station.state}`,
    times,
    elevation: Number(latest.elevation),
    summary: latest.summary,
    hasVelocity: !!velocity,
    rangeKm: RANGE_KM,
    counties: nearbyCounties(origin, RANGE_KM),
    user: hasUserLocation
      ? {
          name: String(userLocation.name ?? '').slice(0, 200),
          ...distanceAndBearing(origin, [userLocation.lat, userLocation.lon]),
        }
      : null,
  });

  const images = velocity ? [...reflectivity, velocity] : reflectivity;

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: [
        { type: 'text', text: prompt },
        ...images.map((data) => ({ type: 'image' as const, mime_type: 'image/png' as const, data: data! })),
      ],
      store: false,
    });

    const text = interaction.output_text?.trim();
    if (!text) {
      return res.status(502).json({ error: 'No analysis was returned for this radar scan.' });
    }

    return res.json({ analysis: text });
  } catch (error: any) {
    return sendGeminiError(res, error, 'Meteorological analysis is currently unavailable. Please try again later.');
  }
});

async function findStation(stationId: string) {
  const known = NEXRAD_STATIONS.find((s) => s.icao === stationId);
  if (known) return { name: known.name, coords: [known.location.lat, known.location.lon] as [number, number] };

  const response = await axios.get(`https://api.weather.gov/radar/stations/${stationId}`, {
    headers: { 'User-Agent': 'NEXRAD-Radar-Pro/1.0' },
  });
  const [lon, lat] = response.data.geometry.coordinates;
  return { name: response.data.properties.name as string, coords: [lat, lon] as [number, number] };
}

// Step 1: which scans to load, newest first. The page then asks for them one at a time,
// so it can show each one as soon as it is ready.
app.post('/api/radar/scans', async (req, res) => {
  const { stationId, upTo } = req.body ?? {};
  if (typeof stationId !== 'string' || !/^[A-Za-z0-9]{4}$/.test(stationId.trim())) {
    return res.status(400).json({ error: 'Valid station ID required' });
  }
  const id = stationId.trim().toUpperCase();
  // For past storms: the newest scan to include.
  if (upTo !== undefined && (typeof upTo !== 'string' || SCAN_KEY.exec(upTo)?.[1] !== id)) {
    return res.status(400).json({ error: 'Valid scan required' });
  }

  try {
    const station = await findStation(id);
    const now = upTo ? new Date(`${upTo.slice(0, 10).replaceAll('/', '-')}T12:00:00Z`) : new Date();
    let contents = await listScans(id, now);
    if (contents.length < RADAR_MAX_FRAMES + SPARE_SCANS) {
      // Archives are grouped by UTC day, so just after midnight UTC the latest scans are under yesterday.
      contents = contents.concat(await listScans(id, new Date(now.getTime() - 86400000)));
    }
    if (upTo) contents = contents.filter((f: any) => f.Key <= upTo);
    if (contents.length === 0) throw new Error(`No recent scans found for ${id}`);

    return res.json({
      stationId: id,
      stationName: station.name,
      stationCoords: station.coords,
      scans: selectProcessableFiles(contents).slice(0, RADAR_MAX_FRAMES + SPARE_SCANS).map((f: any) => f.Key),
      maxFrames: RADAR_MAX_FRAMES,
    });
  } catch (error: any) {
    console.error('[ERROR] Listing scans failed:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

// Extra scans offered in case some can't be used.
const SPARE_SCANS = 4;
const SCAN_KEY = /^\d{4}\/\d{2}\/\d{2}\/([A-Z0-9]{4})\/\1\d{8}_\d{6}(_V\d{2})?(\.gz)?$/;

// Scans never change, so finished frames are kept for repeat searches.
const frameCache = new Map<string, any>();
const FRAME_CACHE_SIZE = 30;

// One scan at a time: each needs up to a few hundred MB while it is being read.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job);
  queue = result.catch(() => {});
  return result;
}

// Step 2: one finished frame.
app.post('/api/radar/frame', async (req, res) => {
  const { scan, role: requestedRole } = req.body ?? {};
  const match = typeof scan === 'string' ? SCAN_KEY.exec(scan) : null;
  if (!match) return res.status(400).json({ error: 'Valid scan required' });
  const role: AnalysisRole = requestedRole === 'latest' || requestedRole === 'earlier' ? requestedRole : null;
  const cacheKey = `${scan} ${role}`;

  try {
    const frame = await inTurn(async () => {
      if (res.destroyed) return null; // the visitor left or started another search
      if (frameCache.has(cacheKey)) return frameCache.get(cacheKey);

      const { coords } = await findStation(match[1]);
      const result = await processNexradFile(scan, coords[0], coords[1], role);
      frameCache.set(cacheKey, result);
      if (frameCache.size > FRAME_CACHE_SIZE) frameCache.delete(frameCache.keys().next().value!);
      return result;
    });
    if (!res.destroyed) res.json({ frame });
  } catch (error: any) {
    console.error('[ERROR] Processing failed:', error.message);
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: 'This radar scan could not be read.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    // Development only: loading Vite in production costs memory the server needs for radar data.
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Deploy target: ${isLowMemoryMode ? 'low-memory radar processing' : 'full-quality radar processing'}`);
    console.log(`Radar settings: size=${RADAR_IMAGE_SIZE}, maxFrames=${RADAR_MAX_FRAMES}, spectralWidth=${RADAR_INCLUDE_SPECTRAL_WIDTH}, maxFileMB=${Math.round(RADAR_MAX_FILE_BYTES / (1024 * 1024))}, radialStride=${RADAR_RADIAL_STRIDE}`);
    if (isLowMemoryMode) {
      const heapMb = Math.round((process.memoryUsage().heapTotal) / (1024 * 1024));
      console.log(`Node heap total: ${heapMb}MB (set NODE_OPTIONS=--max-old-space-size=320 on Render if OOM persists)`);
    }
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[ERROR] Unhandled rejection:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[ERROR] Uncaught exception:', error);
});

startServer();
