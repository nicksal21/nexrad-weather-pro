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

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const isRenderDeploy = process.env.RENDER === 'true';
const isLowMemoryMode = isRenderDeploy || process.env.RADAR_LOW_MEMORY === 'true';
const PORT = Number(process.env.PORT) || 3000;
const RADAR_IMAGE_SIZE = Number(process.env.RADAR_IMAGE_SIZE) || (isLowMemoryMode ? 384 : 2048);
const RADAR_MAX_FRAMES = Number(process.env.RADAR_MAX_FRAMES) || (isLowMemoryMode ? 1 : 10);
const RADAR_DOWNLOAD_TIMEOUT_MS = Number(process.env.RADAR_DOWNLOAD_TIMEOUT_MS) || 45000;
const RADAR_MAX_FILE_BYTES = Number(process.env.RADAR_MAX_FILE_BYTES) || (isLowMemoryMode ? 40 * 1024 * 1024 : 100 * 1024 * 1024);
const RADAR_RADIAL_STRIDE = Number(process.env.RADAR_RADIAL_STRIDE) || (isLowMemoryMode ? 2 : 1);
const RADAR_INCLUDE_SPECTRAL_WIDTH = process.env.RADAR_INCLUDE_SPECTRAL_WIDTH !== undefined
  ? process.env.RADAR_INCLUDE_SPECTRAL_WIDTH === 'true'
  : !isLowMemoryMode;
const RADAR_INCLUDE_MAP_OVERLAYS = process.env.RADAR_INCLUDE_MAP_OVERLAYS !== undefined
  ? process.env.RADAR_INCLUDE_MAP_OVERLAYS === 'true'
  : !isLowMemoryMode;

app.use(cors());
app.use(express.json({ limit: '25mb' }));

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function toDMS(deg: number, isLat: boolean) {
  const absolute = Math.abs(deg);
  const d = Math.floor(absolute);
  const m = Math.floor((absolute - d) * 60);
  const s = Math.round((absolute - d - m / 60) * 3600);
  const direction = deg >= 0 ? (isLat ? 'N' : 'E') : (isLat ? 'S' : 'W');
  return `${d}°${m}'${s}" ${direction}`;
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

// Color tables based on user provided GRLevelX format
const BR_TABLE = [
  { val: -30, c1: [165, 165, 165, 0], c2: [8, 230, 230, 255] },
  { val: 10, c1: [0, 165, 255, 255], c2: [0, 8, 197, 255] },
  { val: 20, c1: [16, 255, 8, 255], c2: [10, 126, 3, 255] },
  { val: 35, c1: [251, 238, 0, 255], c2: [210, 112, 2, 255] },
  { val: 50, c1: [255, 0, 0, 255], c2: [171, 0, 1, 255] },
  { val: 65, c1: [247, 1, 249, 255], c2: [136, 63, 174, 255] },
  { val: 75, c1: [255, 255, 255, 255], c2: [184, 184, 184, 255] },
  { val: 85, c1: [184, 184, 184, 255] },
  { val: 95, c1: [184, 184, 184, 255] }
];

const BV_TABLE = [
  { val: 120, c1: [255, 255, 98, 255] },
  { val: 70, c1: [247, 186, 0, 255] },
  { val: 65, c1: [243, 155, 3, 255] },
  { val: 60, c1: [240, 121, 5, 255] },
  { val: 55, c1: [247, 180, 87, 255] },
  { val: 50, c1: [255, 176, 176, 255] },
  { val: 40, c1: [255, 79, 79, 255] },
  { val: 35, c1: [235, 42, 42, 255], c2: [255, 54, 54, 255] },
  { val: 30, c1: [216, 31, 31, 255] },
  { val: 25, c1: [170, 16, 16, 255], c2: [204, 0, 0, 255] },
  { val: 20, c1: [139, 31, 31, 255] },
  { val: 15, c1: [108, 28, 28, 255], c2: [114, 0, 0, 255] },
  { val: 10, c1: [102, 52, 52, 255] },
  { val: 5, c1: [144, 123, 123, 255], c2: [108, 63, 63, 255] },
  { val: 0, c1: [172, 172, 172, 255] },
  { val: -5, c1: [113, 138, 113, 255] },
  { val: -10, c1: [58, 105, 58, 255] },
  { val: -15, c1: [0, 160, 0, 255], c2: [0, 120, 0, 255] },
  { val: -30, c1: [63, 255, 63, 255] },
  { val: -40, c1: [170, 250, 184, 255] },
  { val: -45, c1: [94, 219, 215, 255] },
  { val: -50, c1: [9, 184, 250, 255] },
  { val: -65, c1: [0, 42, 136, 255] },
  { val: -70, c1: [6, 0, 102, 255] },
  { val: -80, c1: [120, 0, 141, 255] },
  { val: -90, c1: [172, 0, 159, 255] },
  { val: -120, c1: [226, 0, 178, 255] }
];

const SW_TABLE = [
  { val: 0, c1: [5, 5, 6, 255] },
  { val: 2, c1: [42, 42, 49, 255] },
  { val: 4, c1: [78, 77, 91, 255] },
  { val: 6, c1: [115, 114, 133, 255] },
  { val: 8, c1: [152, 148, 173, 255] },
  { val: 10, c1: [200, 109, 105, 255] },
  { val: 12, c1: [246, 75, 42, 255] },
  { val: 14, c1: [248, 116, 52, 255] },
  { val: 16, c1: [250, 161, 63, 255] },
  { val: 18, c1: [252, 203, 73, 255] },
  { val: 20, c1: [255, 244, 83, 255] },
  { val: 22, c1: [255, 248, 111, 255] },
  { val: 24, c1: [255, 250, 140, 255] },
  { val: 26, c1: [255, 251, 170, 255] },
  { val: 28, c1: [255, 252, 199, 255] },
  { val: 30, c1: [255, 254, 226, 255] },
  { val: 32, c1: [246, 246, 246, 255] }
];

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
  addMap: boolean = false,
  stationCoords?: [number, number]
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
      const binIdx = Math.floor(r / data.gate_size);
      
      if (binIdx < data.moment_data.length) {
        const val = data.moment_data[binIdx];
        if (val === null || val === undefined) continue;

        let color: [number, number, number, number];
        if (type === 'reflect') color = getRefColor(val);
        else if (type === 'velocity') color = getVelColor(val);
        else color = getSWColor(val);

        const offset = (y * size + x) * 4;
        buffer[offset] = color[0];
        buffer[offset + 1] = color[1];
        buffer[offset + 2] = color[2];
        buffer[offset + 3] = color[3];
      }
    }
  }

  let image = sharp(buffer, { raw: { width: size, height: size, channels: 4 } });

  if (addMap && stationCoords) {
    const svgOverlay = Buffer.from(`
      <svg width="${size}" height="${size}">
        <rect x="0" y="0" width="${size}" height="${size}" fill="none" stroke="#141414" stroke-width="8"/>
        <circle cx="${center}" cy="${center}" r="20" fill="none" stroke="red" stroke-width="4"/>
        <line x1="${center - 40}" y1="${center}" x2="${center + 40}" y2="${center}" stroke="red" stroke-width="4"/>
        <line x1="${center}" y1="${center - 40}" x2="${center}" y2="${center + 40}" stroke="red" stroke-width="4"/>
        <text x="40" y="80" font-family="monospace" font-size="48" fill="#141414" font-weight="bold">NEXRAD LEVEL II - ${type.toUpperCase()}</text>
        <text x="40" y="140" font-family="monospace" font-size="36" fill="#141414">STATION: ${stationCoords[0].toFixed(4)}, ${stationCoords[1].toFixed(4)}</text>
      </svg>
    `);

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

// Reads blocks only until the first sweep with reflectivity, velocity and spectrum width is
// complete. Sweeps run from the lowest tilt up, so that is the one we draw. Parsing the whole
// archive at once needs several hundred MB and crashes a 512 MB server.
function readLowestSweep(archive: Buffer) {
  const isBlockCompressed = archive.toString('latin1', ARCHIVE_HEADER_BYTES + 4, ARCHIVE_HEADER_BYTES + 7) === 'BZh';
  if (!isBlockCompressed) return readLowestTilt(archive); // older archives can't be read in blocks

  let sweep: { elevNum: number; angle: number; mseconds: number; radials: any[]; types: Set<string> } | null = null;
  const isUsable = () => sweep !== null && sweep.types.size === 3;

  scan: for (const block of archiveBlocks(archive)) {
    const parsed = new Level2Radar(block, { logger: false });

    for (const elevNum of parsed.listElevations()) {
      if (sweep?.elevNum !== elevNum) {
        if (isUsable()) break scan;
        sweep = { elevNum, angle: 0, mseconds: 0, radials: [], types: new Set() };
      }
      for (const { record } of parsed.data[elevNum] as any[]) {
        if (sweep!.radials.length === 0) {
          sweep!.angle = Math.round(record.elevation_angle * 10) / 10;
          sweep!.mseconds = record.mseconds;
        }
        const radial = slimRadial(record);
        for (const type of ['reflect', 'velocity', 'spectrum']) {
          if (radial[type]) sweep!.types.add(type);
        }
        sweep!.radials.push(radial);
      }
    }
  }

  if (!isUsable()) return null;
  return {
    ...sweep!,
    radials: sweep!.radials.filter((_, index) => index % RADAR_RADIAL_STRIDE === 0),
    timestamp: scanTime(archive.readUInt32BE(12), sweep!.mseconds),
  };
}

// Full-quality mode: every sweep at the lowest tilt that has all three data types.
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
      return { angle, radials, timestamp };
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

async function processNexradFile(fileKey: string, fileSize: number | undefined, sLat: number, sLon: number) {
  const fileUrl = `https://unidata-nexrad-level2.s3.amazonaws.com/${fileKey}`;
  console.log(`[DEBUG] Downloading Level II file (${fileSize ? `${Math.round(Number(fileSize) / (1024 * 1024))}MB` : 'unknown size'}): ${fileUrl}`);

  const fileResponse = await axios.get(fileUrl, {
    responseType: 'arraybuffer',
    timeout: RADAR_DOWNLOAD_TIMEOUT_MS,
    ...(isLowMemoryMode ? { maxContentLength: RADAR_MAX_FILE_BYTES } : {}),
  });

  const archive: Buffer = fileResponse.data;
  const scan = isLowMemoryMode ? readLowestSweep(archive) : readLowestTilt(archive);
  if (!scan || scan.radials.length === 0) {
    console.log(`[DEBUG] No elevation found with all three data types in file ${fileKey}. Skipping.`);
    return null;
  }

  const { radials: radialsAtElev, angle: minElevAngle, timestamp } = scan;
  console.log(`[DEBUG] Using elevation ${minElevAngle} deg (${radialsAtElev.length} radials)`);

  const rangeKm = 250;

  const refImg = await generateRadarImage(radialsAtElev, 'reflect', RADAR_IMAGE_SIZE, rangeKm);
  const velImg = await generateRadarImage(radialsAtElev, 'velocity', RADAR_IMAGE_SIZE, rangeKm);
  const swImg = RADAR_INCLUDE_SPECTRAL_WIDTH
    ? await generateRadarImage(radialsAtElev, 'spectrum', RADAR_IMAGE_SIZE, rangeKm)
    : null;

  let refImgMap: Buffer | null = null;
  let velImgMap: Buffer | null = null;
  if (RADAR_INCLUDE_MAP_OVERLAYS) {
    [refImgMap, velImgMap] = await Promise.all([
      generateRadarImage(radialsAtElev, 'reflect', RADAR_IMAGE_SIZE, rangeKm, true, [sLat, sLon]),
      generateRadarImage(radialsAtElev, 'velocity', RADAR_IMAGE_SIZE, rangeKm, true, [sLat, sLon]),
    ]);
  }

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
    timestamp,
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

    const stations = stationsResponse.data.features;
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

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({
      error: 'Gemini API key is not configured. Check Settings > Secrets, or search by NEXRAD station ID (e.g. KINX).',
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
      !Number.isFinite(parsed.lat) ||
      typeof parsed.lon !== 'number' ||
      !Number.isFinite(parsed.lon) ||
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
    console.error('[ERROR] Geocode failed:', error?.message || error);
    const status = typeof error?.status === 'number' ? error.status : 500;
    if (status === 429) {
      return res.status(429).json({ error: 'Rate limit reached while resolving location. Please try again shortly.' });
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      error: error?.message || 'Failed to resolve location.',
    });
  }
});

app.post('/api/radar/analyze', async (req, res) => {
  const { stationName, stationId, resolvedName, bounds, reflectivityImage, velocityImage } = req.body ?? {};

  if (typeof stationName !== 'string' || typeof stationId !== 'string' || typeof resolvedName !== 'string') {
    return res.status(400).json({ error: 'Station details and location name are required.' });
  }

  const validBounds =
    Array.isArray(bounds) &&
    bounds.length === 2 &&
    Array.isArray(bounds[0]) &&
    bounds[0].length === 2 &&
    Array.isArray(bounds[1]) &&
    bounds[1].length === 2 &&
    bounds.every((pair: unknown[]) => pair.every((n) => typeof n === 'number' && Number.isFinite(n)));

  if (!validBounds) {
    return res.status(400).json({ error: 'Valid geographic bounds are required.' });
  }

  const refBase64 = extractPngBase64(reflectivityImage);
  if (!refBase64) {
    return res.status(400).json({ error: 'Valid PNG reflectivity image is required.' });
  }

  const velBase64 = velocityImage ? extractPngBase64(velocityImage) : null;

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({
      error: 'Meteorological analysis requires a Gemini API key configured in Settings > Secrets.',
    });
  }

  const nwLat = bounds[1][0];
  const nwLon = bounds[0][1];
  const seLat = bounds[0][0];
  const seLon = bounds[1][1];

  const prompt = `Analyze this NEXRAD Level II radar data.
Station: ${stationName} (${stationId})
User Location: ${resolvedName}
Bounds: NW: ${toDMS(nwLat, true)} ${toDMS(nwLon, false)}, SE: ${toDMS(seLat, true)} ${toDMS(seLon, false)}

I am providing the latest 0.5-degree reflectivity and velocity frames. The images have a light-mode map layer for geographic context.
The red crosshair indicates the radar station location.

Please provide a detailed meteorological analysis including:
1. Significant precipitation patterns (intensity, movement).
2. Velocity signatures (rotation, wind shear, divergence/convergence).
3. Any severe weather indicators (hook echoes, TVS, bow echoes).
4. Local impacts based on the geographic context provided by the map overlay.`;

  const input: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mime_type: 'image/png'; data: string }
  > = [
    { type: 'text', text: prompt },
    { type: 'image', mime_type: 'image/png', data: refBase64 },
  ];

  if (velBase64) {
    input.push({ type: 'image', mime_type: 'image/png', data: velBase64 });
  }

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input,
      store: false,
    });

    const text = interaction.output_text?.trim();
    if (!text) {
      return res.status(502).json({ error: 'No analysis was returned for this radar scan.' });
    }

    return res.json({ analysis: text });
  } catch (error: any) {
    console.error('[ERROR] Gemini analysis failed:', error?.message || error);
    const message = error?.message || '';
    const status = typeof error?.status === 'number' ? error.status : 500;
    if (status === 429 || message.includes('tokens') || message.includes('rate limit')) {
      return res.status(429).json({
        error: 'Analysis could not be provided at this time due to rate limits or token constraints.',
      });
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      error: 'Meteorological analysis is currently unavailable. Please try again later.',
    });
  }
});

app.post('/api/radar/process', async (req, res) => {
  const { stationId } = req.body;
  if (typeof stationId !== 'string' || !/^[A-Za-z0-9]{3,5}$/.test(stationId.trim())) {
    return res.status(400).json({ error: 'Valid station ID required' });
  }

  const stationIdUpper = stationId.trim().toUpperCase();

  try {
    const now = new Date();
    let contents = await listScans(stationIdUpper, now);
    if (contents.length < RADAR_MAX_FRAMES) {
      // Archives are grouped by UTC day, so just after midnight UTC the latest scans are under yesterday.
      const yesterday = new Date(now.getTime() - 86400000);
      contents = contents.concat(await listScans(stationIdUpper, yesterday));
    }
    if (contents.length === 0) throw new Error(`No recent scans found for ${stationIdUpper}`);

    // Filter and sort by key (timestamp is in filename)
    const files = selectProcessableFiles(contents);

    console.log(`[DEBUG] Found ${contents.length} files, ${files.length} candidate scans${isLowMemoryMode ? ` under ${Math.round(RADAR_MAX_FILE_BYTES / (1024 * 1024))}MB` : ''}`);

    const frames: any[] = [];
    let sLat: number, sLon: number, sName: string;
    
    try {
      const stationCoordsResponse = await axios.get(`https://api.weather.gov/radar/stations/${stationIdUpper}`, {
        headers: { 'User-Agent': 'NEXRAD-Radar-Pro/1.0' }
      });
      [sLon, sLat] = stationCoordsResponse.data.geometry.coordinates;
      sName = stationCoordsResponse.data.properties.name;
    } catch (err) {
      console.warn(`[WARN] Failed to fetch station from weather.gov, checking local list: ${stationIdUpper}`);
      const localStation = NEXRAD_STATIONS.find(s => s.icao === stationIdUpper);
      if (localStation) {
        sLat = localStation.location.lat;
        sLon = localStation.location.lon;
        sName = localStation.name;
      } else {
        throw new Error(`Station ${stationIdUpper} not found`);
      }
    }

    for (const file of files) {
      if (frames.length >= RADAR_MAX_FRAMES) break;
      const frame = await processNexradFile(file.Key, file.Size, sLat, sLon);
      if (frame) frames.push(frame);
    }

    if (frames.length === 0) {
      throw new Error('No processable radar scans found. Recent files may be too large for this server.');
    }

    // Sort frames chronologically
    const sortedFrames = frames.sort((a, b) => a.timestamp - b.timestamp);

    res.json({
      frames: sortedFrames.map(f => ({ ...f, timestamp: new Date(f.timestamp).toISOString() })),
      stationId: stationIdUpper,
      stationName: sName,
      stationCoords: [sLat, sLon]
    });

  } catch (error: any) {
    console.error('[ERROR] Processing failed:', error.message);
    if (!res.headersSent) {
      res.status(500).json({ error: error.message });
    }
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
    console.log(`Deploy target: ${isLowMemoryMode ? 'Render (low-memory radar processing)' : 'local (full-quality radar processing)'}`);
    console.log(`Radar settings: size=${RADAR_IMAGE_SIZE}, maxFrames=${RADAR_MAX_FRAMES}, spectralWidth=${RADAR_INCLUDE_SPECTRAL_WIDTH}, mapOverlays=${RADAR_INCLUDE_MAP_OVERLAYS}, maxFileMB=${Math.round(RADAR_MAX_FILE_BYTES / (1024 * 1024))}, radialStride=${RADAR_RADIAL_STRIDE}`);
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
