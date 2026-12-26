// The texture painting core: color adjustment, brush, undo and redo. It knows nothing about the user interface.
// Result = color-adjusted original + a paint layer on top. Alpha never changes because the game also uses it as a mask.

const TILE = 128; // undo only stores the tiles that were touched
const HISTORY_BYTES = 256 * 1024 * 1024;
export const NEUTRAL = { hue: 0, saturation: 0, brightness: 0 };

/** `hue` in degrees; `saturation` and `brightness` from −100 to 100. */
export function tint(source, target, { hue, saturation, brightness }) {
  if (!hue && !saturation && !brightness) return target.set(source);
  const turn = (((hue % 360) + 360) % 360) / 60;
  const strength = 1 + saturation / 100;
  const gain = 1 + brightness / 100;
  for (let i = 0; i < source.length; i += 4) {
    let r = source[i];
    let g = source[i + 1];
    let b = source[i + 2];
    if (turn) {
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const range = max - min;
      if (range) {
        let h = turn + (max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range);
        if (h < 0) h += 6;
        else if (h >= 6) h -= 6;
        const sector = Math.floor(h);
        const up = min + range * (h - sector);
        const down = max - range * (h - sector);
        if (sector === 0) { r = max; g = up; b = min; }
        else if (sector === 1) { r = down; g = max; b = min; }
        else if (sector === 2) { r = min; g = max; b = up; }
        else if (sector === 3) { r = min; g = down; b = max; }
        else if (sector === 4) { r = up; g = min; b = max; }
        else { r = max; g = min; b = down; }
      }
    }
    const gray = 0.299 * r + 0.587 * g + 0.114 * b;
    target[i] = (gray + (r - gray) * strength) * gain;
    target[i + 1] = (gray + (g - gray) * strength) * gain;
    target[i + 2] = (gray + (b - gray) * strength) * gain;
  }
}

export class Painting {
  /** `pixels`: RGBA that is not premultiplied. */
  constructor({ pixels, width, height }) {
    this.width = width;
    this.height = height;
    this.base = new Uint8ClampedArray(pixels);
    this.tinted = this.base.slice();
    this.out = this.base.slice();
    this.layer = new Uint8ClampedArray(this.base.length);
    this.mask = new Uint8Array(width * height); // area covered by the current stroke
    this.levels = { ...NEUTRAL };
    this.done = [];
    this.undone = [];
    this.stroke = null;
    this.dirty = null;
    this.touch(0, 0, width, height);
  }

  get canUndo() { return !this.stroke && this.done.length > 0; }
  get canRedo() { return !this.stroke && this.undone.length > 0; }

  /** The area that changed since the last call, or null. */
  takeDirty() {
    const { dirty } = this;
    this.dirty = null;
    return dirty && { x: dirty.x0, y: dirty.y0, width: dirty.x1 - dirty.x0, height: dirty.y1 - dirty.y0 };
  }

  touch(x0, y0, x1, y1) {
    const old = this.dirty;
    this.dirty = old
      ? { x0: Math.min(old.x0, x0), y0: Math.min(old.y0, y0), x1: Math.max(old.x1, x1), y1: Math.max(old.y1, y1) }
      : { x0, y0, x1, y1 };
  }

  compose(x0, y0, x1, y1) {
    const { out, tinted, layer, width } = this;
    for (let y = y0; y < y1; y++) {
      for (let i = (y * width + x0) * 4, end = (y * width + x1) * 4; i < end; i += 4) {
        const cover = layer[i + 3] / 255;
        out[i] = tinted[i] + (layer[i] - tinted[i]) * cover;
        out[i + 1] = tinted[i + 1] + (layer[i + 1] - tinted[i + 1]) * cover;
        out[i + 2] = tinted[i + 2] + (layer[i + 2] - tinted[i + 2]) * cover;
      }
    }
    this.touch(x0, y0, x1, y1);
  }

  // ---- Color adjustment ----

  /** Called while a slider is dragged; `keepLevels` writes the result to the history. */
  setLevels(levels) {
    this.levelsBefore ??= this.levels;
    this.levels = { ...levels };
    tint(this.base, this.tinted, this.levels);
    this.compose(0, 0, this.width, this.height);
  }

  keepLevels() {
    const before = this.levelsBefore;
    this.levelsBefore = null;
    if (before && Object.keys(NEUTRAL).some((name) => before[name] !== this.levels[name])) this.remember({ levels: before, size: 0 });
  }

  // ---- Brush ----

  /** `color`: [r, g, b]; `size` in texture pixels; `softness` and `opacity` from 0 to 1. */
  begin(brush) {
    this.keepLevels();
    this.stroke = { ...brush, tiles: new Map(), at: null };
  }

  /** A continuous line from the previous point to (x, y). */
  lineTo(x, y) {
    const { stroke, width, height, mask, layer } = this;
    if (!stroke) return;
    const from = stroke.at ?? { x, y };
    stroke.at = { x, y };
    const radius = stroke.size / 2;
    const reach = radius + 1;
    const x0 = Math.max(0, Math.floor(Math.min(from.x, x) - reach));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, y) - reach));
    const x1 = Math.min(width, Math.ceil(Math.max(from.x, x) + reach));
    const y1 = Math.min(height, Math.ceil(Math.max(from.y, y) + reach));
    if (x0 >= x1 || y0 >= y1) return;

    const dx = x - from.x;
    const dy = y - from.y;
    const length = dx * dx + dy * dy;
    const edge = Math.max(1, radius * stroke.softness);
    const [r, g, b] = stroke.color;
    for (let ty = Math.floor(y0 / TILE); ty * TILE < y1; ty++) {
      for (let tx = Math.floor(x0 / TILE); tx * TILE < x1; tx++) {
        const tile = this.tileAt(tx, ty);
        const key = `${tx},${ty}`;
        let before = stroke.tiles.get(key);
        for (let py = Math.max(y0, tile.y); py < Math.min(y1, tile.y + tile.height); py++) {
          for (let px = Math.max(x0, tile.x); px < Math.min(x1, tile.x + tile.width); px++) {
            const cx = px + 0.5;
            const cy = py + 0.5;
            const along = length ? Math.min(1, Math.max(0, ((cx - from.x) * dx + (cy - from.y) * dy) / length)) : 0;
            const distance = Math.hypot(cx - from.x - along * dx, cy - from.y - along * dy);
            let cover = Math.min(1, (radius + 0.5 - distance) / edge);
            if (cover <= 0) continue;
            cover = Math.round(cover * cover * (3 - 2 * cover) * 255);
            const at = py * width + px;
            if (cover <= mask[at]) continue; // overlapping within one stroke must not get darker
            if (!before) {
              before = { ...tile, pixels: this.readTile(tile) };
              stroke.tiles.set(key, before);
            }
            mask[at] = cover;
            const alpha = (cover / 255) * stroke.opacity;
            const old = ((py - tile.y) * tile.width + px - tile.x) * 4;
            const rest = (before.pixels[old + 3] / 255) * (1 - alpha);
            const total = alpha + rest;
            const i = at * 4;
            layer[i] = (r * alpha + before.pixels[old] * rest) / total;
            layer[i + 1] = (g * alpha + before.pixels[old + 1] * rest) / total;
            layer[i + 2] = (b * alpha + before.pixels[old + 2] * rest) / total;
            layer[i + 3] = total * 255;
          }
        }
      }
    }
    this.compose(x0, y0, x1, y1);
  }

  end() {
    const { stroke } = this;
    if (!stroke) return;
    this.stroke = null;
    const tiles = [...stroke.tiles.values()];
    for (const { x, y, width, height } of tiles) {
      for (let row = y; row < y + height; row++) this.mask.fill(0, row * this.width + x, row * this.width + x + width);
    }
    if (tiles.length) this.remember({ tiles, size: tiles.reduce((sum, tile) => sum + tile.pixels.length, 0) });
  }

  colorAt(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return null;
    const i = (Math.floor(y) * this.width + Math.floor(x)) * 4;
    return [...this.out.subarray(i, i + 3)];
  }

  tileAt(tx, ty) {
    const x = tx * TILE;
    const y = ty * TILE;
    return { x, y, width: Math.min(TILE, this.width - x), height: Math.min(TILE, this.height - y) };
  }

  readTile({ x, y, width, height }) {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((y + row) * this.width + x) * 4;
      pixels.set(this.layer.subarray(start, start + width * 4), row * width * 4);
    }
    return pixels;
  }

  // ---- History ----

  remember(entry) {
    this.done.push(entry);
    this.undone = [];
    let total = this.done.reduce((sum, { size }) => sum + size, 0);
    while (total > HISTORY_BYTES && this.done.length > 1) {
      total -= this.done.shift().size;
      this.trimmed = true; // the oldest steps are gone, so the texture counts as changed even after undoing everything
    }
  }

  get changed() { return this.done.length > 0 || Boolean(this.trimmed) || Boolean(this.levelsBefore); }

  undo() {
    if (this.canUndo) this.undone.push(this.swap(this.done.pop()));
  }

  redo() {
    if (this.canRedo) this.done.push(this.swap(this.undone.pop()));
  }

  /** Swaps the recorded state with the current one, which is why undo and redo are the same operation. */
  swap(entry) {
    if (entry.levels) {
      const now = this.levels;
      this.setLevels(entry.levels);
      this.levelsBefore = null;
      return { ...entry, levels: now };
    }
    for (const tile of entry.tiles) {
      const { x, y, width, height } = tile;
      const now = this.readTile(tile);
      for (let row = 0; row < height; row++) {
        this.layer.set(tile.pixels.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * this.width + x) * 4);
      }
      tile.pixels = now;
      this.compose(x, y, x + width, y + height);
    }
    return entry;
  }
}
