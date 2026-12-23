// Open one of the trefoil's three loops into two strands that pass under the
// welcome copy. The other two loops are still rotations of the same curves.
const degree = Math.PI / 180;
const entry = 149;
const exit = 100;
const strands = 28;

function point(t: number, strand: number) {
  const radius = 132 + 62 * Math.cos(3 * t) + 62 * strand + 8 * Math.cos(6 * t);
  const angle = 2 * t + .41 * strand - 1.18 + .24 * Math.sin(3 * t) + 16 * degree;
  const dr = -186 * Math.sin(3 * t) - 48 * Math.sin(6 * t);
  const da = 2 + .72 * Math.cos(3 * t);
  const x = Math.cos(angle), y = Math.sin(angle);
  // Offsets along the tangent give the control points for a smooth join.
  return (offset = 0) => [
    radius * x + offset * (dr * x - radius * da * y),
    radius * y + offset * (dr * y + radius * da * x),
  ].map(value => value.toFixed(1)).join(",");
}

function curve(start: number, end: number, strand: number, reverse = false) {
  const steps = Math.ceil((end - start) / 6);
  const step = (end - start) * degree / steps;
  let from = point(start * degree, strand);
  const points: string[] = [];
  if (start === entry) {
    points.push(
      `-1250,${240 - 54 * strand}`, `-848,${120 - 45 * strand}`, `-632,${387 - 65 * strand}`,
      `-402,${189 - 64 * strand}`, `-278,${82.25 - 63.46 * strand}`, from(-20 * degree),
    );
  }
  points.push(from());
  for (let i = 1; i <= steps; i++) {
    const to = point(start * degree + i * step, strand);
    points.push(from(step / 3), to(-step / 3), to());
    from = to;
  }
  if (end === exit) {
    points.push(
      from(12.5 * degree), `-197,${140 + 112 * strand}`, `-313,${225 + 32 * strand}`,
      `-429,${310 - 48 * strand}`, `-619,${368 - 21 * strand}`, `-1125,${240 + 37 * strand}`,
    );
  }
  if (reverse) points.reverse();
  return (reverse ? "L" : "M") + points[0] + "C" + points.slice(1).join(" ");
}

function ribbon(start: number, end: number, id?: string) {
  // Cover the far side of each crossing without hiding the adjoining curves.
  const a = start === entry ? start : start + 5;
  const b = end === exit ? end : end - 5;
  const mask = curve(a, b, -.5) + curve(a, b, .5, true) + "Z";
  return (
    <g id={id}>
      <path fill="var(--ground)" opacity=".96" stroke="none" d={mask} />
      {Array.from({ length: strands }, (_, i) => {
        const position = i / (strands - 1);
        return <path key={i} strokeOpacity={.29 + .55 * position} d={curve(start, end, position - .5)} />;
      })}
    </g>
  );
}

// Compute the geometry once, only when the first-run route is loaded.
const knot = (
  <g stroke="url(#mex-ink)" strokeWidth="1.07">
    {ribbon(60, exit)}
    {ribbon(180, 240, "mex-under")}
    <use href="#mex-under" transform="rotate(-120)" />
    {ribbon(0, 60, "mex-over")}
    {ribbon(entry, 180)}
    <use href="#mex-over" transform="rotate(120)" />
  </g>
);

export function MemoryKnot() {
  return (
    <svg viewBox="-250 -250 500 500" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="mex-ink" cx="0" cy="0" r="960" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--copper)" />
          <stop offset=".087" stopColor="var(--rim)" />
          <stop offset=".15" stopColor="var(--shine)" />
          <stop offset=".22" stopColor="var(--bronze)" />
          <stop offset=".33" stopColor="var(--copper)" />
          <stop offset=".51" stopColor="var(--strand)" />
          <stop offset=".75" stopColor="var(--fade)" />
          <stop offset=".935" stopColor="var(--ground)" />
        </radialGradient>
      </defs>
      {knot}
    </svg>
  );
}
