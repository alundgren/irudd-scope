/** A gear's outline around the origin: `teeth` straight-sided teeth on a pitch circle. */
function gear(teeth: number, pitch: number, turn: number) {
  const step = (2 * Math.PI) / teeth;
  const point = (radius: number, angle: number) =>
    `${(radius * Math.cos(angle)).toFixed(2)} ${(radius * Math.sin(angle)).toFixed(2)}`;
  const outline = Array.from({ length: teeth }, (_, tooth) => {
    const middle = turn + tooth * step;
    return [
      point(pitch - 1.1, middle - step * 0.32),
      point(pitch + 1.1, middle - step * 0.16),
      point(pitch + 1.1, middle + step * 0.16),
      point(pitch - 1.1, middle + step * 0.32),
    ].join("L");
  }).join("L");
  const bore = pitch * 0.34;
  return `M${outline}ZM${bore} 0A${bore} ${bore} 0 1 0 ${-bore} 0A${bore} ${bore} 0 1 0 ${bore} 0Z`;
}
// Eight teeth drive six, so the small gear starts half a tooth round and turns a third faster.
const LARGE = gear(8, 5.6, 0);
const SMALL = gear(6, 4.2, Math.PI / 6);

/** Work of unknown length: two meshed gears that turn until it ends. */
export function Working({ label }: { label: string }) {
  return (
    <svg className="fm-gears" viewBox="0 0 26 16" role="img" aria-label={label}>
      <g transform="translate(8 8)">
        <path d={LARGE} fillRule="evenodd" />
      </g>
      <g transform="translate(17.8 8)">
        <path d={SMALL} fillRule="evenodd" />
      </g>
    </svg>
  );
}
