import * as THREE from './vendor/three/three.module.js';
import { OrbitControls } from './vendor/three/OrbitControls.js';

/** Every part has an unlit material (as in the game) and a lit one; the light setting switches between them. */
const materialsOf = (part) => new Set(Object.values(part.userData.materials));

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.append(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 1, 20000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.grid = new THREE.GridHelper(600, 24, 0x3a3f47, 0x25292f);
    this.grid.visible = false; // only shown under a model
    this.scene.add(this.grid);
    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.5);
    this.scene.add(this.sun, new THREE.HemisphereLight(0xffffff, 0x8890a0, 1.4));
    this.grid.material.toneMapped = false;
    this.renderer.toneMapping = THREE.LinearToneMapping; // leaves colors alone at an exposure of 1
    this.textures = new Map();
    this.parts = [];
    this.setLight({ shaded: false, brightness: 1, angle: 0 });
    this.timer = new THREE.Timer();
    this.playing = true;
    this.speed = 1;
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop((time) => {
      this.timer.update(time); // advance while hidden too, so the animation does not jump when shown
      if (!container.clientWidth || this.paused) return; // do not draw while invisible
      const step = this.playing ? this.timer.getDelta() * this.speed : 0;
      if (step) this.mixer?.update(step);
      this.effect?.update(step, this.camera);
      this.controls.update();
      this.render();
    });
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (!width || !height) return;
    this.renderer.setSize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  clear() {
    this.clearHighlight();
    this.setEffect(null);
    this.mixer?.stopAllAction();
    this.mixer = this.action = null;
    this.root.clear();
    for (const part of this.parts) {
      part.geometry.dispose();
      materialsOf(part).forEach((material) => material.dispose());
    }
    for (const texture of this.textures.values()) texture.dispose();
    this.skeleton?.dispose();
    this.skeleton = null;
    this.textures.clear();
    this.parts = [];
    this.grid.visible = false;
  }

  /** `angle`: where the light comes from in degrees, 0 is the front. Without `shaded` only the brightness matters. */
  setLight({ shaded, brightness, angle }) {
    this.shaded = shaded;
    this.renderer.toneMappingExposure = brightness;
    const turn = THREE.MathUtils.degToRad(angle);
    this.sun.position.set(Math.sin(turn), 0.8, Math.cos(turn));
    for (const part of this.parts) this.applyMaterial(part);
  }

  applyMaterial(part) {
    part.material = part.userData.materials[this.shaded ? 'shaded' : 'flat'];
  }

  show({ mesh, skeleton, submeshes, textures }) {
    this.clear();
    this.root.scale.x = -1; // the game uses a left-handed coordinate system
    for (const texture of textures) this.setTexture(texture);

    const attributes = {
      position: new THREE.BufferAttribute(mesh.position, 3),
      normal: new THREE.BufferAttribute(mesh.normal, 3),
      uv: new THREE.BufferAttribute(mesh.uv, 2),
    };
    if (skeleton) {
      this.buildSkeleton(skeleton);
      attributes.skinIndex = new THREE.BufferAttribute(this.boneIndices(mesh, skeleton), 4);
      attributes.skinWeight = new THREE.BufferAttribute(mesh.weights, 4);
    }
    for (const submesh of submeshes) {
      const geometry = new THREE.BufferGeometry();
      for (const [name, attribute] of Object.entries(attributes)) geometry.setAttribute(name, attribute);
      geometry.setIndex(new THREE.BufferAttribute(mesh.index.subarray(submesh.start, submesh.start + submesh.count), 1));
      const map = this.textures.get(submesh.texture) ?? null;
      const look = { map, color: map ? 0xffffff : 0x8a94a3, alphaTest: 0.1, side: THREE.DoubleSide };
      const flat = new THREE.MeshBasicMaterial(look);
      const part = skeleton ? new THREE.SkinnedMesh(geometry, flat) : new THREE.Mesh(geometry, flat);
      part.userData.materials = { flat, shaded: new THREE.MeshLambertMaterial(look) };
      this.applyMaterial(part);
      part.frustumCulled = false;
      part.visible = !submesh.hidden;
      part.userData.texture = submesh.texture;
      part.userData.label = submesh.name;
      if (skeleton) part.bind(this.skeleton, new THREE.Matrix4());
      this.root.add(part);
      this.parts.push(part);
    }
    if (skeleton) this.mixer = new THREE.AnimationMixer(this.root);
    this.grid.visible = true;
    this.frame();
  }

  buildSkeleton({ joints }) {
    const bones = joints.map((joint, index) => {
      const bone = new THREE.Bone();
      bone.name = `joint${index}`;
      bone.position.fromArray(joint.t);
      bone.quaternion.fromArray(joint.r);
      bone.scale.fromArray(joint.s);
      return bone;
    });
    const byId = new Map(joints.map((joint, index) => [joint.id, bones[index]]));
    joints.forEach((joint, index) => {
      const parent = byId.get(joint.parent);
      (parent && parent !== bones[index] ? parent : this.root).add(bones[index]);
    });
    this.jointNames = new Map(joints.map((joint, index) => [joint.hash, bones[index].name]));
    this.root.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(bones, joints.map((joint) => new THREE.Matrix4().fromArray(joint.inverse)));
  }

  /** Vertices point into the skeleton's "influence" list, and that list points to the joints. */
  boneIndices(mesh, { joints, influences }) {
    const byId = new Map(joints.map((joint, index) => [joint.id, index]));
    const direct = mesh.direct || !influences.length;
    return mesh.bones.map((bone) => byId.get(direct ? bone : influences[bone]) ?? 0);
  }

  makeMap({ pixels, width, height }) {
    const map = new THREE.DataTexture(pixels, width, height);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    map.magFilter = THREE.LinearFilter;
    map.minFilter = THREE.LinearMipmapLinearFilter;
    map.generateMipmaps = true;
    map.anisotropy = 4;
    map.needsUpdate = true;
    return map;
  }

  setTexture(texture) {
    if (texture.error) return null;
    const map = this.makeMap(texture);
    this.textures.get(texture.id)?.dispose();
    this.textures.set(texture.id, map);
    for (const part of this.parts) {
      if (part.userData.texture !== texture.id) continue;
      for (const material of materialsOf(part)) {
        material.map = map;
        material.color.set(0xffffff);
        material.needsUpdate = true;
      }
    }
    return map;
  }

  /** Shows an effect (see particles.js) around the model, in place of the previous one. */
  setEffect(effect) {
    this.effect?.dispose();
    this.effect = effect;
    if (effect) this.root.add(effect.group);
  }

  /** Hides the model without touching which parts are ticked, so that an effect can be seen on its own. */
  showModel(visible) {
    for (const part of this.parts) for (const material of materialsOf(part)) material.visible = visible;
  }

  /** Tints the given parts on the model for a moment. */
  highlight(indices) {
    this.clearHighlight();
    const material = new THREE.MeshBasicMaterial({
      color: 0xe0b354, transparent: true, opacity: 0.6, side: THREE.DoubleSide, toneMapped: false,
      depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const copies = indices.map((index) => this.parts[index]).filter((part) => part.visible).map((part) => {
      const copy = part.isSkinnedMesh ? new THREE.SkinnedMesh(part.geometry, material) : new THREE.Mesh(part.geometry, material);
      if (part.isSkinnedMesh) copy.bind(part.skeleton, part.bindMatrix);
      copy.morphTargetInfluences = part.morphTargetInfluences;
      copy.frustumCulled = false;
      part.add(copy);
      return copy;
    });
    this.marked = { material, copies, timer: setTimeout(() => this.clearHighlight(), 900) };
  }

  clearHighlight() {
    if (!this.marked) return;
    clearTimeout(this.marked.timer);
    this.marked.copies.forEach((copy) => copy.removeFromParent());
    this.marked.material.dispose();
    this.marked = null;
  }

  play(animation) {
    if (!animation || !this.mixer) return this.playClip(null);
    const { times, values, joints, animated } = animation;
    const stride = joints.length * 10;
    const pick = (joint, offset, size) => {
      const out = new Float32Array(times.length * size);
      for (let frame = 0; frame < times.length; frame++) {
        const start = frame * stride + joint * 10 + offset;
        out.set(values.subarray(start, start + size), frame * size);
      }
      return out;
    };
    const tracks = joints.flatMap((hash, index) => {
      const name = this.jointNames.get(hash);
      if (!name || !animated[index]) return [];
      return [
        new THREE.VectorKeyframeTrack(`${name}.position`, times, pick(index, 0, 3)),
        new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, times, pick(index, 3, 4)),
        new THREE.VectorKeyframeTrack(`${name}.scale`, times, pick(index, 7, 3)),
      ];
    });
    this.playClip(new THREE.AnimationClip('clip', -1, tracks));
  }

  playClip(clip) {
    if (!this.mixer) return;
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
    this.action = clip ? this.mixer.clipAction(clip).play() : null;
  }

  /** Moves the animation to its first frame. */
  rewind() {
    this.mixer?.setTime(0);
  }

  /** Position in the current animation, in seconds. */
  get time() {
    return this.action?.time ?? 0;
  }

  seek(time) {
    this.mixer?.setTime(time);
  }

  /** The box around the visible parts in world coordinates. */
  bounds() {
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    this.root.updateMatrixWorld(true);
    for (const part of this.parts.filter((part) => part.visible)) {
      const { index, attributes } = part.geometry;
      for (let i = 0; i < index.count; i++) box.expandByPoint(point.fromBufferAttribute(attributes.position, index.getX(i)));
    }
    [box.min.x, box.max.x] = [-box.max.x, -box.min.x];
    return box;
  }

  frame() {
    const box = this.bounds();
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.y, Math.max(size.x, size.z) / Math.max(this.camera.aspect, 0.5));
    const distance = (radius / 2 / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.35;
    this.camera.near = distance / 500;
    this.camera.far = distance * 40;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.camera.position.set(center.x + distance * 0.3, center.y + distance * 0.18, center.z + distance);
    this.controls.update();
  }

  /** A copy of the view at twice the resolution, without the grid and with a transparent background. */
  snapshot() {
    this.clearHighlight();
    const ratio = this.renderer.getPixelRatio();
    this.renderer.setPixelRatio(Math.max(ratio, 2));
    this.grid.visible = false;
    this.render();
    const { width, height } = this.renderer.domElement;
    const copy = new OffscreenCanvas(width, height);
    copy.getContext('2d').drawImage(this.renderer.domElement, 0, 0);
    this.grid.visible = true;
    this.renderer.setPixelRatio(ratio);
    this.render();
    return copy;
  }

  /** Turns the current view into a PNG cover. */
  capture() {
    this.clearHighlight();
    this.grid.visible = false;
    this.render();
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext('2d');
    context.fillStyle = '#16191d';
    context.fillRect(0, 0, 1280, 720);
    const { width, height } = this.renderer.domElement;
    const scale = Math.max(1280 / width, 720 / height);
    context.drawImage(this.renderer.domElement, (1280 - width * scale) / 2, (720 - height * scale) / 2, width * scale, height * scale);
    this.grid.visible = true;
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  }
}

/** Links the cameras of two viewers: whichever one is turned, the other follows. */
export function linkCameras(first, second) {
  let lead = first;
  const follow = (from, to) => {
    to.controls.target.copy(from.controls.target);
    to.camera.position.copy(from.camera.position);
    to.controls.update();
  };
  for (const [viewer, other] of [[first, second], [second, first]]) {
    viewer.controls.addEventListener('start', () => { lead = viewer; });
    viewer.controls.addEventListener('change', () => { if (lead === viewer) follow(viewer, other); });
  }
  return {
    align(viewer) {
      lead = viewer;
      follow(viewer, viewer === first ? second : first);
    },
  };
}
