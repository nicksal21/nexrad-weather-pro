// Rebuilds public/example/example.json, the storm visitors can open without a key.
// Start the app first (npm run dev). With GEMINI_API_KEY set, Gemini writes the analysis;
// without it, the saved analysis is kept.
import fs from 'fs';

const FILE = 'public/example/example.json';
const APP = process.env.APP_URL || 'http://localhost:3000';
const key = process.env.GEMINI_API_KEY?.trim();

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(APP + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `${path} failed with status ${response.status}`);
  return data;
}

const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const list = await post('/api/radar/scans', { stationId: saved.stationId, upTo: saved.scan });

const frames: any[] = [];
for (const scan of list.scans) {
  if (frames.length === 10) break;
  const role = frames.length === 0 ? 'latest' : frames.length === 2 ? 'earlier' : null;
  const { frame } = await post('/api/radar/frame', { scan, role });
  if (frame) frames.unshift(frame);
  console.log(`${frames.length} of ${Math.min(10, list.scans.length)}: ${scan}`);
}
if (frames.length === 0) throw new Error('No scans could be read.');

if (key) {
  const { analysis } = await post(
    '/api/radar/analyze',
    { stationId: saved.stationId, userLocation: null, frames: frames.filter((f) => f.reflectivityMap) },
    { 'x-gemini-key': key }
  );
  saved.analysis = analysis;
  saved.analysisBy = 'Gemini';
}

// The page doesn't need the images made for the AI.
saved.frames = frames.map((frame) => ({ ...frame, reflectivityMap: null, velocityMap: null, summary: null }));
fs.writeFileSync(FILE, JSON.stringify(saved));
console.log(`Saved ${frames.length} scans. Analysis by ${saved.analysisBy}.`);
