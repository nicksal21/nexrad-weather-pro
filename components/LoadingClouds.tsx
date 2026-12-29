import React, { useEffect, useState } from 'react';

// Same outline and stroke as the Lucide weather icons used elsewhere in the app.
const CLOUD = 'M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242';

function Cloud({ kind, size, delay = 0 }: { kind: 'rain' | 'snow'; size: number; delay?: number }) {
  const columns = kind === 'rain' ? [8, 12, 16] : [7.5, 12, 16.5];
  return (
    <svg
      width={size}
      height={(size * 27) / 24}
      viewBox="0 0 24 27"
      fill="none"
      stroke="currentColor"
      strokeWidth={size < 40 ? 2 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <g className="cloud-drift" style={{ animationDelay: `${delay}s` }}>
        <path d={CLOUD} />
        {/* Two drops per column, half a cycle apart, so something is always falling. */}
        {columns.flatMap((x, column) =>
          [0, 0.5].map((offset) => {
            const cycle = kind === 'rain' ? 1.3 : 3;
            const style = { animationDelay: `${-(cycle * (offset + column * 0.31))}s` };
            return kind === 'rain' ? (
              <path key={`${x}-${offset}`} className="cloud-rain" style={style} d={`M${x} 15v2.6`} />
            ) : (
              <circle key={`${x}-${offset}`} className="cloud-snow" style={style} cx={x} cy={15.5} r={0.75} fill="currentColor" stroke="none" />
            );
          })
        )}
      </g>
    </svg>
  );
}

// "Loading", "Loading.", "Loading..", "Loading...", then around again. The space for all
// three dots is always there, so the text never shifts.
function LoadingText() {
  const [dots, setDots] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setDots((d) => (d + 1) % 4), 450);
    return () => clearInterval(timer);
  }, []);
  return (
    <span aria-hidden="true">
      Loading
      {[1, 2, 3].map((n) => (
        <span key={n} style={{ visibility: dots >= n ? 'visible' : 'hidden' }}>.</span>
      ))}
    </span>
  );
}

export function LoadingClouds({ detail, size = 'large' }: { detail: string; size?: 'large' | 'small' }) {
  const large = size === 'large';
  return (
    <div
      role="status"
      className={`flex flex-col items-center justify-center text-center text-[#141414] ${large ? 'min-h-[60vh] py-16' : 'py-16'}`}
    >
      <span className="sr-only">Loading. {detail}</span>
      <div className={`flex items-end ${large ? 'gap-6 mb-8' : 'gap-3 mb-5'}`}>
        <Cloud kind="rain" size={large ? 76 : 40} />
        <Cloud kind="snow" size={large ? 108 : 56} delay={-1.6} />
        <Cloud kind="rain" size={large ? 76 : 40} delay={-3.1} />
      </div>
      <p className={`font-bold tracking-tight ${large ? 'text-3xl' : 'text-lg'}`}>
        <LoadingText />
      </p>
      <p className={`mt-2 font-mono max-w-xl ${large ? 'text-sm' : 'text-xs'}`} aria-hidden="true">
        {detail}
      </p>
    </div>
  );
}

// Small version that sits on the map while earlier scans arrive.
export function LoadingStrip({ detail }: { detail: string }) {
  return (
    <div role="status" className="flex items-center gap-2.5 bg-[#141414] text-[#E4E3E0] px-3 py-2">
      <Cloud kind="rain" size={22} />
      <span className="sr-only">Loading. {detail}</span>
      <span className="text-xs font-bold">
        <LoadingText />
      </span>
      <span className="text-xs font-mono" aria-hidden="true">{detail}</span>
    </div>
  );
}
