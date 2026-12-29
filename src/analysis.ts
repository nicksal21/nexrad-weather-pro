const KNOTS_PER_MPS = 1.94384;

export interface SweepSummary {
  maxDbz: number | null;
  maxDbzKm: number | null;
  maxDbzBearing: number | null;
  percentOver20: number;
  percentOver35: number;
  percentOver50: number;
  strongestInboundKt: number | null;
  strongestOutboundKt: number | null;
}

// Measured from the data, so the analysis doesn't have to guess numbers from colors.
export function summarizeSweep(radials: any[], rangeKm: number): SweepSummary {
  let area = 0;
  let over20 = 0;
  let over35 = 0;
  let over50 = 0;
  let peak = { dbz: -Infinity, km: 0, bearing: 0 };
  const speeds: number[] = [];

  for (const radial of radials) {
    const { reflect, velocity } = radial;
    if (reflect) {
      const v = reflect.moment_data;
      for (let i = 0; i < v.length; i++) {
        const km = reflect.first_gate + i * reflect.gate_size;
        if (km > rangeKm) break;
        area += km; // a gate covers more ground the farther out it is
        if (v[i] == null) continue;
        if (v[i] >= 20) over20 += km;
        if (v[i] >= 35) over35 += km;
        if (v[i] >= 50) over50 += km;
        // Two neighbors must agree, so one noisy gate can't set the peak.
        const dbz = Math.min(v[i], v[i - 1] ?? -Infinity, v[i + 1] ?? -Infinity);
        if (dbz > peak.dbz) peak = { dbz, km, bearing: radial.azimuth };
      }
    }
    if (velocity) for (const v of velocity.moment_data) if (v != null) speeds.push(v);
  }

  speeds.sort((a, b) => a - b);
  // The 0.5% and 99.5% points, because single gates are often noise.
  const knots = (fraction: number) => Math.round(speeds[Math.floor(fraction * (speeds.length - 1))] * KNOTS_PER_MPS);
  const percent = (part: number) => (area ? Math.round((part / area) * 1000) / 10 : 0);
  const hasPeak = Number.isFinite(peak.dbz);

  return {
    maxDbz: hasPeak ? Math.round(peak.dbz) : null,
    maxDbzKm: hasPeak ? Math.round(peak.km) : null,
    maxDbzBearing: hasPeak ? Math.round(peak.bearing) : null,
    percentOver20: percent(over20),
    percentOver35: percent(over35),
    percentOver50: percent(over50),
    strongestInboundKt: speeds.length ? Math.max(0, -knots(0.005)) : null,
    strongestOutboundKt: speeds.length ? Math.max(0, knots(0.995)) : null,
  };
}

interface Place {
  name: string;
  km: number;
  direction: string;
}

interface PromptInput {
  stationId: string;
  stationName: string;
  times: Date[];
  elevation: number;
  summary: any;
  hasVelocity: boolean;
  rangeKm: number;
  counties: Place[];
  user: Place | null;
}

const utc = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const place = (p: Place) => `${p.name} ${Math.round(p.km)} km ${p.direction}`;

export function analysisPrompt(input: PromptInput) {
  const { times, summary, counties, user } = input;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : 'not available');
  const latest = times[times.length - 1];
  const minutes = Math.round((latest.getTime() - times[0].getTime()) / 60000);
  // Too close together or too far apart says nothing about movement.
  const canCompare = times.length > 1 && minutes >= 2 && minutes <= 60;
  const isAirportRadar = /^T/.test(input.stationId) && input.stationId !== 'TJUA';

  const images = times.map((t, i) => `Image ${i + 1}: reflectivity, ${utc(t)}`);
  if (input.hasVelocity) images.push(`Image ${times.length + 1}: velocity, ${utc(latest)}`);

  return `Analyze these weather radar images for a general reader.

RADAR
Station: ${input.stationId}, ${input.stationName}
Type: ${isAirportRadar ? 'TDWR airport radar. It covers less ground than a NEXRAD radar and is prone to radio interference, which shows as straight spokes from the center.' : 'WSR-88D (NEXRAD)'}
Beam angle: ${num(input.elevation)} degrees

IMAGES
${images.join('\n')}
North is up and the radar is at the red cross. The view reaches ${input.rangeKm} km each way, with dashed rings every 50 km. Dark lines are coastlines and state borders; thin lines are county borders.

COLORS
Reflectivity (dBZ): cyan to light blue below 10, blue 10-20, green 20-35, yellow to orange 35-50, red 50-65, magenta and purple 65-75, white above 75.
Velocity (knots, along the beam only): greens, then cyan and blue, are toward the radar; browns, reds, then orange are away from it; gray is near zero. Brighter is faster.

MEASURED FROM THE LATEST SCAN (trust these over the colors)
Peak reflectivity: ${num(summary?.maxDbz)} dBZ, ${num(summary?.maxDbzKm)} km from the radar at bearing ${num(summary?.maxDbzBearing)} degrees
Share of the area at or above 20 / 35 / 50 dBZ: ${num(summary?.percentOver20)}% / ${num(summary?.percentOver35)}% / ${num(summary?.percentOver50)}%
Fastest typical wind toward / away from the radar: ${num(summary?.strongestInboundKt)} / ${num(summary?.strongestOutboundKt)} knots

PLACES (county centers, distance and direction from the radar)
${counties.map(place).join('; ') || 'None listed'}
${user ? `The reader searched for: ${place(user)} of the radar.` : 'The reader searched for the radar station itself.'}

WRITE
Start with a one or two sentence summary of what is happening now. Then use these headings:
1. Precipitation: how strong it is and where, using the county names above.
2. Movement: ${canCompare ? `compare the two reflectivity images, which are ${minutes} minutes apart.` : 'say in one sentence that these scans cannot show movement.'}
3. Wind: what the velocity image shows, including any rotation or strong shear.
4. Severe weather signs: name only what is clearly visible, or say none are.
5. What it means locally.${user ? ' Focus on the place the reader searched for.' : ''}

RULES
- Keep it under 350 words. Do not describe the image format, colors, or these instructions.
- If echoes look like insects, birds, ground clutter, or interference, say so in one sentence.
- Radar shows precipitation and wind along the beam. It does not show lightning, flooding, fog, or cloud, so do not say those are present or absent.
- Do not give an all-clear or a forecast. End by pointing the reader to weather.gov for official warnings.`;
}
