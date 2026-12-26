// Texture editor: the texture on the left, the live model on the right. Nothing is written to the skin before Apply.
import { $ } from './dom.js';
import { Painting, NEUTRAL } from './paint.js';
import { t, percent, onLanguageChange } from './i18n.js';

const LEVELS = { hue: 'level-hue', saturation: 'level-saturation', brightness: 'level-brightness' };
const signed = (value) => (value > 0 ? `+${value}` : `${value}`);
const toHex = (color) => `#${color.map((part) => part.toString(16).padStart(2, '0')).join('')}`;
const fromHex = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

/** @param run runs work behind the busy indicator @param onToggle(open) arranges the rest of the page */
export function createEditor({ run, onToggle }) {
  const area = $('paint-area');
  const canvas = $('paint-canvas');
  const ring = $('paint-ring');
  const context = canvas.getContext('2d');
  let painting = null;
  let job = null; // { preview(source), refresh(), apply(source), cancel() }
  let view = { x: 0, y: 0, zoom: 1 };
  let pan = null;
  let frame = 0;
  let pendingLevels = false;

  // ---- Drawing ----

  /** Copies the changed area to the screen and the model at most once per frame. */
  function schedule() {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      flush();
    });
  }

  function flush() {
    if (!painting) return;
    if (pendingLevels) {
      pendingLevels = false;
      painting.setLevels(readLevels());
    }
    const dirty = painting.takeDirty();
    if (dirty) {
      const { x, y, width, height } = dirty;
      const image = new ImageData(width, height);
      for (let row = 0; row < height; row++) {
        const start = ((y + row) * painting.width + x) * 4;
        image.data.set(painting.out.subarray(start, start + width * 4), row * width * 4);
      }
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255; // show the color of transparent areas too
      context.putImageData(image, x, y);
      job.refresh();
    }
    $('paint-undo').disabled = !painting.canUndo;
    $('paint-redo').disabled = !painting.canRedo;
  }

  // ---- Color adjustment ----

  const readLevels = () => Object.fromEntries(Object.entries(LEVELS).map(([name, id]) => [name, Number($(id).value)]));

  function showLevels(levels) {
    for (const [name, id] of Object.entries(LEVELS)) {
      $(id).value = levels[name];
      $(`${id}-text`).textContent = signed(levels[name]) + (name === 'hue' ? '°' : '');
    }
  }

  function keepLevels() {
    flush();
    painting.keepLevels();
    schedule();
  }

  for (const id of Object.values(LEVELS)) {
    $(id).oninput = () => {
      showLevels(readLevels());
      pendingLevels = true;
      schedule();
    };
    $(id).onchange = keepLevels;
  }
  $('levels-reset').onclick = () => {
    showLevels(NEUTRAL);
    pendingLevels = true;
    keepLevels();
  };

  // ---- Brush ----

  function showBrush() {
    $('brush-size-text').textContent = `${$('brush-size').value} px`;
    $('brush-softness-text').textContent = percent($('brush-softness').value);
    $('brush-opacity-text').textContent = percent($('brush-opacity').value);
    const size = Number($('brush-size').value) * view.zoom;
    ring.style.width = ring.style.height = `${size}px`;
  }
  for (const id of ['brush-size', 'brush-softness', 'brush-opacity']) $(id).oninput = showBrush;

  function place() {
    canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    canvas.style.imageRendering = view.zoom > 2 ? 'pixelated' : 'auto';
    showBrush();
  }

  function fit() {
    const { clientWidth: width, clientHeight: height } = area;
    const zoom = Math.min((width - 32) / painting.width, (height - 32) / painting.height);
    view = { zoom, x: (width - painting.width * zoom) / 2, y: (height - painting.height * zoom) / 2 };
    place();
  }
  $('paint-fit').onclick = fit;

  const inArea = (event) => {
    const box = area.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const inTexture = (event) => {
    const { x, y } = inArea(event);
    return [(x - view.x) / view.zoom, (y - view.y) / view.zoom];
  };

  area.onpointerdown = (event) => {
    if (!painting || painting.stroke || pan) return;
    if (event.button === 1 || event.button === 2) pan = { ...inArea(event), from: { ...view } };
    else if (event.button !== 0) return;
    else if (event.altKey) {
      const color = painting.colorAt(...inTexture(event));
      if (color) $('brush-color').value = toHex(color);
      return;
    } else {
      flush();
      painting.begin({
        color: fromHex($('brush-color').value),
        size: Number($('brush-size').value),
        softness: Number($('brush-softness').value) / 100,
        opacity: Number($('brush-opacity').value) / 100,
      });
      painting.lineTo(...inTexture(event));
      schedule();
    }
    area.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  area.onpointermove = (event) => {
    const { x, y } = inArea(event);
    ring.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    if (pan) {
      view = { ...view, x: pan.from.x + x - pan.x, y: pan.from.y + y - pan.y };
      place();
    } else if (painting?.stroke) {
      const steps = event.getCoalescedEvents?.() ?? [];
      for (const step of steps.length ? steps : [event]) painting.lineTo(...inTexture(step));
      schedule();
    }
  };
  const finish = () => {
    pan = null;
    painting?.end();
    if (painting) schedule();
  };
  area.onpointerup = area.onpointercancel = area.onlostpointercapture = finish;
  area.oncontextmenu = (event) => event.preventDefault();
  area.addEventListener('wheel', (event) => {
    if (!painting) return;
    event.preventDefault();
    const { x, y } = inArea(event);
    const zoom = Math.min(40, Math.max(0.05, view.zoom * Math.exp(-event.deltaY * 0.0015)));
    const ratio = zoom / view.zoom;
    view = { zoom, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio };
    place();
  }, { passive: false });

  // ---- History ----

  function step(name) {
    if (!painting || painting.stroke) return;
    keepLevels();
    painting[name]();
    showLevels(painting.levels);
    schedule();
  }
  $('paint-undo').onclick = () => step('undo');
  $('paint-redo').onclick = () => step('redo');
  addEventListener('keydown', (event) => {
    if (!painting || $('editor').inert || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    step(key === 'y' || event.shiftKey ? 'redo' : 'undo');
  });

  // ---- Opening and closing ----

  function close() {
    cancelAnimationFrame(frame);
    frame = 0;
    painting = null;
    job = null;
    canvas.width = canvas.height = 1;
    area.hidden = $('editor').hidden = true;
    onToggle(false);
  }

  $('paint-apply').onclick = () => run(t('editor.saving'), async () => {
    flush();
    painting.keepLevels();
    area.inert = $('editor').inert = true;
    try {
      const { out: pixels, width, height } = painting;
      if (painting.changed) await job.apply({ pixels, width, height });
      else await job.cancel();
      close();
    } finally {
      area.inert = $('editor').inert = false;
    }
  });
  $('paint-cancel').onclick = () => {
    if (painting.changed && !confirm(t('editor.discard'))) return;
    run(t('editor.closing'), async () => {
      await job.cancel();
      close();
    });
  };

  onLanguageChange(showBrush);

  return {
    /** `source`: { pixels, width, height }; `work.preview` binds the model to the output buffer, `work.refresh` updates it. */
    open(name, source, work) {
      painting = new Painting(source);
      job = work;
      pan = null;
      pendingLevels = false;
      canvas.width = painting.width;
      canvas.height = painting.height;
      $('editor-name').textContent = name;
      $('editor-size').textContent = `${painting.width}×${painting.height}`;
      const largest = Math.max(painting.width, painting.height);
      $('brush-size').max = Math.max(8, Math.round(largest / 4));
      $('brush-size').value = Math.max(2, Math.round(largest / 32));
      showLevels(NEUTRAL);
      area.hidden = $('editor').hidden = false;
      onToggle(true);
      job.preview({ pixels: painting.out, width: painting.width, height: painting.height });
      fit();
      flush();
    },
    get isOpen() { return painting !== null; },
    get changed() { return Boolean(painting?.changed); },
  };
}
