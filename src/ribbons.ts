const PIXELS_PER_SECOND = 84;
const STEP = 4;
const TWISTS_PER_SECOND = 1.15;
const GAP = 9;

const HERS = { body: "#3f95ab", sheen: "#8fd0dc", edge: "#1f5f73" };
const YOURS = { body: "#f3bd49", sheen: "#ffe6a6", edge: "#b67c1c" };

type Ribbon = typeof HERS;

/**
 * The seam between her side of the call and yours. Each voice is a ribbon that
 * swells as it speaks. They're woven at the middle, under Mika, and drift left;
 * whenever you both talk at once, they cross.
 */
export class Ribbons {
  private readonly canvas: HTMLCanvasElement;
  private readonly still = matchMedia("(prefers-reduced-motion: reduce)");
  private her: number[] = [];
  private you: number[] = [];
  private twist: number[] = [];
  private phase = 0;
  private moved = 0;
  private time = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  draw(dt: number, now: { her: number; you: number; together: boolean }): void {
    const { canvas } = this;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width) return;
    const ratio = Math.min(devicePixelRatio, 2);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }

    // Once a crossing starts it finishes, so even a quick "mm-hm" leaves a full twist.
    const turn = Math.PI * 2;
    if (now.together || this.phase % turn > 0.001) {
      const next = this.phase + dt * TWISTS_PER_SECOND * turn;
      const done = Math.ceil(this.phase / turn - 1e-9) * turn;
      this.phase = now.together || next < done ? next : done;
    }

    const moving = !this.still.matches;
    this.time += moving ? dt : 0;
    this.moved += moving ? dt * PIXELS_PER_SECOND : 0;
    const middle = width / 2;
    const count = Math.ceil(middle / STEP) + 3;
    while (this.moved >= STEP) {
      this.moved -= STEP;
      this.her.unshift(now.her);
      this.you.unshift(now.you);
      this.twist.unshift(this.phase);
    }
    this.her.length = this.you.length = this.twist.length = Math.min(count, this.her.length);

    // One point per step, left to right: woven past, the present, then the loose ends.
    const points: { x: number; her: number; you: number; phase: number; loose: number }[] = [];
    for (let i = this.her.length - 1; i >= 0; i--) {
      points.push({ x: middle - this.moved - i * STEP, her: this.her[i]!, you: this.you[i]!, phase: this.twist[i]!, loose: 0 });
    }
    if (points.length < count - 1) points.unshift({ x: -STEP, her: 0, you: 0, phase: 0, loose: 0 });
    for (let x = middle; x <= width + STEP; x += STEP) {
      const fade = Math.exp(-(x - middle) / 42);
      points.push({ x, her: now.her * fade, you: now.you * fade, phase: this.phase, loose: Math.min(1, (x - middle) / 110) });
    }

    const g = canvas.getContext("2d")!;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    const centre = height / 2;
    // Speech starts abruptly; cloth doesn't.
    for (let pass = 0; pass < 3; pass++) {
      soften(points, "her");
      soften(points, "you");
    }
    const lines = points.map(({ x, her, you, phase, loose }) => {
      const wave = Math.sin(x * 0.011 + this.time * 0.9) * 1.6;
      const across = Math.cos(phase) + (1 - Math.cos(phase)) * loose * loose * (3 - 2 * loose);
      const gap = (GAP + 5 * Math.min(her, you)) * across;
      return { x, over: Math.sin(phase) * (1 - loose) >= 0, her: centre + wave - gap, you: centre + wave + gap, herHalf: 2.3 + 13 * her, youHalf: 2.3 + 13 * you };
    });

    // Draw run by run so whichever ribbon is on top changes at each crossing.
    for (let from = 0; from < lines.length - 1; ) {
      let to = from + 1;
      while (to < lines.length - 1 && lines[to]!.over === lines[from]!.over) to++;
      const run = lines.slice(from, to + 1);
      const hers = run.map(({ x, her, herHalf }) => ({ x, y: her, half: herHalf }));
      const yours = run.map(({ x, you, youHalf }) => ({ x, y: you, half: youHalf }));
      if (lines[from]!.over) {
        strip(g, yours, YOURS, this.moved);
        strip(g, hers, HERS, this.moved);
      } else {
        strip(g, hers, HERS, this.moved);
        strip(g, yours, YOURS, this.moved);
      }
      from = to;
    }
  }
}

function soften<K extends string>(points: Record<K, number>[], key: K): void {
  let before = points[0]?.[key] ?? 0;
  for (let i = 1; i < points.length - 1; i++) {
    const here = points[i]![key];
    points[i]![key] = (before + 2 * here + points[i + 1]![key]) / 4;
    before = here;
  }
}

function strip(g: CanvasRenderingContext2D, points: { x: number; y: number; half: number }[], ribbon: Ribbon, moved: number): void {
  const band = (top: number, bottom: number, shift = 0) => {
    g.beginPath();
    for (const { x, y, half } of points) g.lineTo(x, y + half * top + shift);
    for (let i = points.length - 1; i >= 0; i--) g.lineTo(points[i]!.x, points[i]!.y + points[i]!.half * bottom + shift);
    g.closePath();
    g.fill();
  };
  g.fillStyle = "rgb(30 12 24 / 0.28)";
  band(-1, 1, 3);
  g.fillStyle = ribbon.body;
  band(-1, 1);
  g.globalAlpha = 0.55;
  g.fillStyle = ribbon.sheen;
  band(-0.55, -0.05);
  g.globalAlpha = 1;

  // Stitching along both edges, only where the ribbon is wide enough to show it.
  g.strokeStyle = ribbon.edge;
  g.lineWidth = 1;
  g.setLineDash([5, 4]);
  for (const side of [-1, 1]) {
    g.lineDashOffset = moved;
    g.beginPath();
    let drawing = false;
    for (const { x, y, half } of points) {
      if (half < 6) drawing = false;
      else if (drawing) g.lineTo(x, y + side * (half - 2.4));
      else g.moveTo(x, y + side * (half - 2.4)), (drawing = true);
    }
    g.stroke();
  }
  g.setLineDash([]);
}
