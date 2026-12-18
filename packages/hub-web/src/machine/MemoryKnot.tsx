// A trefoil repeats every 120°. Draw the three lower sections before the three
// upper sections, reusing the same two sets of curves at each rotation.
const sector = Math.PI / 3;
const point = (t: number, strand: number) => {
  const radius = 132 + 62 * Math.cos(3 * t) + 62 * strand + 8 * Math.cos(6 * t);
  const angle = 2 * t + .41 * strand - 1.18 + .24 * Math.sin(3 * t);
  const dr = -186 * Math.sin(3 * t) - 48 * Math.sin(6 * t);
  const da = 2 + .72 * Math.cos(3 * t);
  const x = Math.cos(angle), y = Math.sin(angle);
  return (offset = 0) => [
    250 + radius * x + offset * (dr * x - radius * da * y),
    250 + radius * y + offset * (dr * y + radius * da * x),
  ].map(value => value.toFixed(1)).join(",");
};

function curve(start: number, end: number, strand: number, move = "M") {
  const step = (end - start) / 9;
  let from = point(start, strand);
  let d = move + from();
  for (let i = 1; i <= 9; i++) {
    const to = point(start + i * step, strand);
    d += `C${from(step / 3)} ${to(-step / 3)} ${to()}`;
    from = to;
  }
  return d;
}

function ribbon(start: number, id: string) {
  const end = start + sector;
  const mask = curve(start + .14, end - .14, -.5) + curve(end - .14, start + .14, .5, "L") + "Z";
  return (
    <g id={id} stroke={`url(#${id}-ink)`} strokeWidth="1.12">
      <path fill="var(--knot-background)" opacity=".75" stroke="none" d={mask} />
      {Array.from({ length: 29 }, (_, i) => (
        <path key={i} strokeOpacity={.56 + .41 * i / 28} d={curve(start - .0006, end + .0006, i / 28 - .5)} />
      ))}
    </g>
  );
}

// Geometry is static and only loaded on the first-run route.
const under = ribbon(sector, "mex-under");
const over = ribbon(0, "mex-over");

export function MemoryKnot() {
  return (
    <svg viewBox="0 0 500 500" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="mex-under-ink" cx="250" cy="250" r="221" gradientUnits="userSpaceOnUse">
          <stop offset=".30" stopColor="var(--copper)" />
          <stop offset=".55" stopColor="#78371d" />
          <stop offset=".79" stopColor="#b94f21" />
          <stop offset="1" stopColor="var(--rim)" />
        </radialGradient>
        <radialGradient id="mex-over-ink" cx="250" cy="250" r="221" gradientUnits="userSpaceOnUse">
          <stop offset=".30" stopColor="var(--copper)" />
          <stop offset=".55" stopColor="var(--shine)" />
          <stop offset=".79" stopColor="var(--bronze)" />
          <stop offset="1" stopColor="var(--rim)" />
        </radialGradient>
        {under}
        {over}
      </defs>
      {["mex-under", "mex-over"].map(id => (
        <g key={id}>
          <use href={`#${id}`} />
          <use href={`#${id}`} transform="rotate(120 250 250)" />
          <use href={`#${id}`} transform="rotate(240 250 250)" />
        </g>
      ))}
    </svg>
  );
}
