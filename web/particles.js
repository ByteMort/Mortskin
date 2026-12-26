// Plays a visual effect on the stage. This is an approximation of the game's particle system: camera-facing and flat images and
// meshes are simulated; trails and beams depend on the movement of the caster and are reported as skipped.
import * as THREE from './vendor/three/three.module.js';

const MAX_PARTICLES = 200; // per emitter
const MAX_CYCLE = 6; // seconds before the effect starts again
const ENDLESS = 2.5; // how long emitters and particles without an end are shown
const PAUSE = 0.4;
const NO_LEVELS = { hue: 0, saturation: 0, brightness: 0 };
const ADDITIVE = new Set([0, 2, 4]); // everything else is blended by its alpha

const VERTEX = `
  attribute vec4 tone; attribute vec4 frame; attribute vec2 state;
  varying vec2 vUv; varying vec2 vFrameUv; varying vec4 vTone; varying vec2 vState;
  void main() {
    vUv = uv; vFrameUv = uv * frame.zw + frame.xy; vTone = tone; vState = state;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }`;
// The colors are used as they are stored, without conversion, because the game blends them that way too. `tint` matches paint.js.
const FRAGMENT = `
  uniform sampler2D map, ramp, factor, erosion; uniform bool hasRamp, hasFactor, hasErosion; uniform vec3 levels;
  varying vec2 vUv; varying vec2 vFrameUv; varying vec4 vTone; varying vec2 vState;
  vec3 tint(vec3 c, float gain) {
    float high = max(c.r, max(c.g, c.b)), low = min(c.r, min(c.g, c.b)), range = high - low;
    if (levels.x != 0.0 && range > 0.0001) {
      float h = high == c.r ? (c.g - c.b) / range : high == c.g ? 2.0 + (c.b - c.r) / range : 4.0 + (c.r - c.g) / range;
      h = mod(h + levels.x, 6.0);
      c = low + range * clamp(vec3(abs(h - 3.0) - 1.0, 2.0 - abs(h - 2.0), 2.0 - abs(h - 4.0)), 0.0, 1.0);
    }
    float gray = dot(c, vec3(0.299, 0.587, 0.114));
    return max((gray + (c - gray) * levels.y) * gain, 0.0);
  }
  vec4 texel(vec4 c) { return vec4(min(tint(c.rgb, levels.z), 1.0), c.a); }
  void main() {
    vec4 color = texel(texture2D(map, vFrameUv)) * vec4(tint(vTone.rgb, 1.0), vTone.a);
    if (hasRamp) color *= texel(texture2D(ramp, vec2(vState.x, 0.5)));
    if (hasFactor) color *= texel(texture2D(factor, vUv));
    if (hasErosion) color.a *= smoothstep(vState.y * 1.1 - 0.1, vState.y * 1.1, texture2D(erosion, vUv).r + 0.001);
    if (color.a < 0.004) discard;
    gl_FragColor = vec4(color.rgb, min(color.a, 1.0));
  }`;

/** Value of a curve at `time` (0 to 1). */
function along(times, values, time) {
  if (!times?.length || values.length === 1 || time <= times[0]) return values[0];
  let next = times.findIndex((at) => at >= time);
  if (next < 0) return values[values.length - 1];
  const before = next - 1;
  const part = (time - times[before]) / (times[next] - times[before] || 1);
  const [a, b] = [values[before], values[next]];
  return Array.isArray(a) ? a.map((item, index) => item + (b[index] - item) * part) : a + (b - a) * part;
}

const curve = (value, time, fallback) =>
  (value?.dynamics?.values?.length ? along(value.dynamics.times, value.dynamics.values, time) : value?.constantValue ?? fallback);

/** A value for a new particle: the curve at `time` times a random factor for each component. */
function birth(value, time, fallback) {
  const base = curve(value, time, fallback);
  const tables = value?.dynamics?.probabilityTables;
  if (!tables) return base;
  const chance = (table) => (table?.keyValues?.length ? along(table.keyTimes, table.keyValues, Math.random()) : 1);
  return Array.isArray(base) ? base.map((item, index) => item * chance(tables[index])) : base * chance(tables[0]);
}

const vector = (value) => (Array.isArray(value) ? value : [0, 0, 0]);

function textureOf({ pixels, width, height }) {
  const map = new THREE.DataTexture(pixels, width, height);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

/** One emitter: its particles and the instanced mesh that draws them. */
class Emitter {
  constructor(data, { textures, meshes, levels, order }) {
    this.data = data;
    this.start = data.timeBeforeFirstEmission ?? 0;
    this.burst = data.isSingleParticle === true;
    this.length = this.burst ? 0 : data.lifetime > 0 ? data.lifetime : ENDLESS;
    this.flat = data.primitive?.type === 'VfxPrimitiveArbitraryQuad' || Boolean(data.mesh);
    this.particles = [];
    const shape = data.mesh ? meshes.get(data.mesh) : new THREE.PlaneGeometry(1, 1);
    // The game counts texture rows from the top.
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.index = shape.index;
    this.geometry.setAttribute('position', shape.getAttribute('position'));
    this.geometry.setAttribute('uv', data.mesh ? shape.getAttribute('uv') : new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
    const attribute = (size) => new THREE.InstancedBufferAttribute(new Float32Array(MAX_PARTICLES * size), size).setUsage(THREE.DynamicDrawUsage);
    this.tone = attribute(4);
    this.frame = attribute(4);
    this.state = attribute(2);
    this.geometry.setAttribute('tone', this.tone);
    this.geometry.setAttribute('frame', this.frame);
    this.geometry.setAttribute('state', this.state);
    const { main, color, mult, erosion } = data.maps;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
      uniforms: {
        map: { value: textures.get(main) }, ramp: { value: textures.get(color) ?? null }, factor: { value: textures.get(mult) ?? null },
        erosion: { value: textures.get(erosion) ?? null }, hasRamp: { value: Boolean(color) }, hasFactor: { value: Boolean(mult) },
        hasErosion: { value: Boolean(erosion) }, levels,
      },
      ...(ADDITIVE.has(data.blendMode ?? 0) && {
        blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
      }),
    });
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_PARTICLES);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.renderOrder = order;
  }

  /** When everything this emitter shows is over. */
  get end() {
    const life = this.data.particleLifetime;
    const longest = Math.max(...(life?.dynamics?.values ?? [life?.constantValue ?? 1]));
    return this.start + this.length + (longest > 0 ? longest : ENDLESS);
  }

  restart() {
    this.particles = [];
    this.due = 0;
    this.fired = false;
  }

  spawn(time) {
    if (this.particles.length >= MAX_PARTICLES) return;
    const { data } = this;
    const at = this.length ? Math.min(time / this.length, 1) : 0;
    const life = birth(data.particleLifetime, at, 1);
    const place = vector(curve(data.EmitterPosition, at)).slice();
    this.offset(at).forEach((value, axis) => { place[axis] += value; });
    const frames = Math.max(data.numFrames ?? 1, 1);
    this.particles.push({
      age: 0, life: life > 0 ? life : ENDLESS, place, speed: [...vector(birth(data.birthVelocity, at))],
      pull: vector(birth(data.birthAcceleration, at)), drag: vector(birth(data.birthDrag, at)),
      size: vector(birth(data.birthScale0, at, [1, 1, 1])), turn: [...vector(birth(data.birthRotation0, at))], spin: vector(birth(data.birthRotationalVelocity0, at)),
      color: birth(data.birthColor, at, [1, 1, 1, 1]), shift: birth(data.birthUVOffset, at, [0, 0]), scroll: birth(data.birthUvScrollRate, at, [0, 0]),
      frame: (data.startFrame ?? 0) + (data.isRandomStartFrame ? Math.floor(Math.random() * frames) : 0),
    });
  }

  /** Where in its spawn shape a particle starts. */
  offset(at) {
    const shape = this.data.SpawnShape;
    if (Array.isArray(shape?.emitOffset)) return shape.emitOffset;
    if (shape?.emitOffset) return vector(birth(shape.emitOffset, at));
    if (Array.isArray(shape?.Size)) return shape.Size.map((size) => (Math.random() - 0.5) * size);
    if (typeof shape?.radius !== 'number') return [0, 0, 0];
    const angle = Math.random() * Math.PI * 2;
    return [Math.cos(angle) * shape.radius, Math.random() * (shape.height ?? 0), Math.sin(angle) * shape.radius];
  }

  update(time, step) {
    const { data } = this;
    const local = time - this.start;
    if (local >= 0) {
      if (this.burst) {
        if (!this.fired) for (let i = Math.max(1, Math.round(curve(data.rate, 0, 1))); i > 0; i--) this.spawn(0);
        this.fired = true;
      } else if (local <= this.length) {
        this.due += this.fired ? Math.max(curve(data.rate, local / this.length, 0), 0) * step : 1;
        this.fired = true;
        for (; this.due >= 1; this.due--) this.spawn(local);
      }
    }
    for (const particle of this.particles) {
      particle.age += step;
      const world = vector(curve(data.worldAcceleration, particle.age / particle.life));
      for (let axis = 0; axis < 3; axis++) {
        particle.speed[axis] = (particle.speed[axis] + (particle.pull[axis] + world[axis]) * step) * Math.exp(-Math.max(particle.drag[axis], 0) * step);
        particle.place[axis] += particle.speed[axis] * step;
        particle.turn[axis] += particle.spin[axis] * step;
      }
    }
    this.particles = this.particles.filter((particle) => particle.age < particle.life);
  }

  /** Writes the particles to the instanced mesh; `right` and `up` are the camera's axes in the space of the effect. */
  draw({ right, up, back }) {
    const { data, mesh } = this;
    const [columns, rows] = data.texDiv ?? [1, 1];
    const frames = Math.max(data.numFrames ?? 1, 1);
    this.particles.forEach((particle, index) => {
      const at = particle.age / particle.life;
      const grow = vector(curve(data.scale0, at, [1, 1, 1]));
      const size = data.isUniformScale ? [0, 0, 0].fill(particle.size[0] * grow[0]) : particle.size.map((value, axis) => value * grow[axis]);
      const added = vector(curve(data.rotation0, at));
      const turn = particle.turn.map((value, axis) => THREE.MathUtils.degToRad(value + added[axis]));
      if (this.flat) {
        rotation.setFromEuler(euler.set(turn[0], turn[1], turn[2], 'YXZ'));
        matrix.makeRotationFromQuaternion(rotation);
      } else if (data.isDirectionOriented && Math.hypot(...particle.speed) > 1) {
        axisY.fromArray(particle.speed).normalize();
        axisX.crossVectors(axisY, back);
        if (axisX.lengthSq() < 1e-4) axisX.copy(right);
        matrix.makeBasis(axisX.normalize(), axisY, axisZ.crossVectors(axisX, axisY));
      } else {
        const roll = turn[0] + turn[1] + turn[2];
        axisX.copy(right).multiplyScalar(Math.cos(roll)).addScaledVector(up, Math.sin(roll));
        axisY.copy(up).multiplyScalar(Math.cos(roll)).addScaledVector(right, -Math.sin(roll));
        matrix.makeBasis(axisX, axisY, back);
      }
      matrix.scale(scale.set(size[0], size[1], data.mesh ? size[2] : 1)).setPosition(...particle.place);
      mesh.setMatrixAt(index, matrix);
      const color = curve(data.Color, at, [1, 1, 1, 1]);
      this.tone.setXYZW(index, ...particle.color.map((value, part) => value * color[part]));
      const frame = Math.floor(particle.frame + particle.age * (data.frameRate ?? 0)) % frames;
      this.frame.setXYZW(index, (frame % columns) / columns + particle.shift[0] + particle.scroll[0] * particle.age,
        Math.floor(frame / columns) / rows + particle.shift[1] + particle.scroll[1] * particle.age, 1 / columns, 1 / rows);
      this.state.setXY(index, Math.min(at, 0.99), curve(data.alphaErosionDefinition?.erosionDriveCurve, at, 0));
    });
    mesh.count = this.particles.length;
    for (const attribute of [mesh.instanceMatrix, this.tone, this.frame, this.state]) attribute.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

const matrix = new THREE.Matrix4();
const rotation = new THREE.Quaternion();
const euler = new THREE.Euler();
const scale = new THREE.Vector3();
const axisX = new THREE.Vector3();
const axisY = new THREE.Vector3();
const axisZ = new THREE.Vector3();

export class Effect {
  /** `data`: the result of the worker's loadEffect. */
  constructor({ emitters, textures, meshes }) {
    this.group = new THREE.Group();
    this.levels = { value: new THREE.Vector3(0, 1, 1) };
    this.textures = new Map(textures.map((item) => [item.id, textureOf(item)]));
    this.meshes = new Map(meshes.map(({ id, position, uv }) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      return [id, geometry];
    }));
    const shown = emitters.filter((item) => item.maps.main && (!item.primitive || item.mesh || item.primitive.type === 'VfxPrimitiveArbitraryQuad'));
    this.skipped = emitters.length - shown.length;
    this.emitters = shown.map((item, index) => new Emitter(item, {
      textures: this.textures, meshes: this.meshes, levels: this.levels, order: 1000 + (item.pass ?? 0) * 100 + index,
    }));
    this.group.add(...this.emitters.map((emitter) => emitter.mesh));
    // Effects of flying blades are placed below their origin, which would be under the floor here.
    const lowest = Math.min(0, ...this.emitters.map(({ data }) => vector(curve(data.EmitterPosition, 0))[1] + (Array.isArray(data.SpawnShape?.emitOffset) ? data.SpawnShape.emitOffset[1] : 0)));
    if (lowest < -15) this.group.position.y = 80 - lowest;
    this.cycle = Math.min(Math.max(0, ...this.emitters.map((emitter) => emitter.end)), MAX_CYCLE) + PAUSE;
    this.restart();
  }

  restart() {
    this.time = 0;
    this.emitters.forEach((emitter) => emitter.restart());
  }

  /** Previews other colors without changing the effect. */
  tint({ hue, saturation, brightness } = NO_LEVELS) {
    this.levels.value.set((((hue % 360) + 360) % 360) / 60, 1 + saturation / 100, 1 + brightness / 100);
  }

  update(step, camera) {
    // Long frames are simulated in small steps so that fast particles do not jump.
    for (let left = Math.min(step, 0.25); left > 0; left -= 1 / 60) {
      const part = Math.min(left, 1 / 60);
      this.time += part;
      if (this.time > this.cycle) this.restart();
      this.emitters.forEach((emitter) => emitter.update(this.time, part));
    }
    // The model is mirrored, so the camera's axes are turned into the mirrored space.
    camera.matrixWorld.extractBasis(axes.right, axes.up, axes.back);
    for (const axis of Object.values(axes)) axis.x *= -1;
    this.emitters.forEach((emitter) => emitter.draw(axes));
  }

  dispose() {
    this.group.removeFromParent();
    this.emitters.forEach((emitter) => emitter.dispose());
    this.meshes.forEach((geometry) => geometry.dispose());
    this.textures.forEach((texture) => texture.dispose());
  }
}

const axes = { right: new THREE.Vector3(), up: new THREE.Vector3(), back: new THREE.Vector3() };
