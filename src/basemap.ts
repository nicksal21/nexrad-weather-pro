import { createRequire } from 'module';
import { feature, mesh } from 'topojson-client';

// US Census borders from the us-atlas package. Drawn on the server so the images sent for
// analysis show real places, without needing a map provider's key.
const require = createRequire(import.meta.url);

type LatLon = [number, number];
interface County {
  name: string;
  center: LatLon;
}

let atlas: { countyLines: number[][][]; stateLines: number[][][]; counties: County[] } | null = null;

function loadAtlas() {
  if (atlas) return atlas;
  const topology = require('us-atlas/counties-10m.json');
  const { counties, states } = topology.objects;
  const features = (feature(topology, counties) as any).features;
  atlas = {
    countyLines: (mesh(topology, counties, (a, b) => a !== b) as any).coordinates,
    // Every state edge, which includes the coastline and national border.
    stateLines: (mesh(topology, states) as any).coordinates,
    counties: features.filter((f: any) => f.geometry).map((f: any) => ({
      name: f.properties.name,
      center: largestRingCenter(f.geometry),
    })),
  };
  return atlas;
}

function largestRingCenter(geometry: any): LatLon {
  const rings: number[][][] =
    geometry.type === 'Polygon' ? [geometry.coordinates[0]] : geometry.coordinates.map((p: any) => p[0]);
  let best = { area: -1, center: [0, 0] as LatLon };
  for (const ring of rings) {
    let area = 0;
    let x = 0;
    let y = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      const cross = ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
      area += cross;
      x += (ring[i][0] + ring[i + 1][0]) * cross;
      y += (ring[i][1] + ring[i + 1][1]) * cross;
    }
    if (Math.abs(area) > best.area) best = { area: Math.abs(area), center: [y / (3 * area), x / (3 * area)] };
  }
  return best.center;
}

const rad = (deg: number) => (deg * Math.PI) / 180;
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

export function distanceAndBearing([lat1, lon1]: LatLon, [lat2, lon2]: LatLon) {
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const y = Math.sin(dLon) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLon);
  const bearing = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return { km, bearing, direction: COMPASS[Math.round(bearing / 22.5) % 16] };
}

export function nearbyCounties(origin: LatLon, rangeKm: number) {
  return loadAtlas()
    .counties.map((c) => ({ name: c.name, ...distanceAndBearing(origin, c.center) }))
    .filter((c) => c.km <= rangeKm)
    .sort((a, b) => a.km - b.km)
    .slice(0, 40);
}

// Same projection as the radar: true distance and bearing from the station, north up.
export function basemapSvg(origin: LatLon, size: number, rangeKm: number) {
  const { countyLines, stateLines } = loadAtlas();
  const center = size / 2;
  const scale = center / rangeKm;
  const degreesLat = (rangeKm * 1.5) / 111;
  const degreesLon = degreesLat / Math.cos(rad(origin[0]));

  const path = (lines: number[][][]) => {
    let d = '';
    for (const line of lines) {
      let drawing = false;
      for (const [lon, lat] of line) {
        if (Math.abs(lat - origin[0]) > degreesLat || Math.abs(lon - origin[1]) > degreesLon) {
          drawing = false;
          continue;
        }
        const { km, bearing } = distanceAndBearing(origin, [lat, lon]);
        const x = center + km * scale * Math.sin(rad(bearing));
        const y = center - km * scale * Math.cos(rad(bearing));
        d += `${drawing ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
        drawing = true;
      }
    }
    return d;
  };

  const rings = [50, 100, 150, 200, 250]
    .map((km) => `<circle cx="${center}" cy="${center}" r="${km * scale}" stroke="#141414" stroke-opacity=".28" stroke-dasharray="3 6"/>`)
    .join('');

  // No text here: servers often have no fonts, and labels then turn into empty boxes.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" fill="none">
    <path d="${path(countyLines)}" stroke="#141414" stroke-opacity=".38" stroke-width="1"/>
    <path d="${path(stateLines)}" stroke="#141414" stroke-opacity=".9" stroke-width="2"/>
    ${rings}
    <path d="M${center - 14} ${center}h28M${center} ${center - 14}v28" stroke="#d00000" stroke-width="3"/>
  </svg>`;
}
