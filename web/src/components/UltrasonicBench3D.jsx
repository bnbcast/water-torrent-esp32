import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { coneRadiusCm, formatCm, waterDistanceCm, zoneForDistance } from './tank3dMath.js';

// Scene units: 1 unit = 1 cm. Bench runs along +X: sensor face at x=0,
// target board front face at the (clamped) effective distance, axis at y=40.
// Schematic exaggeration: the HC-SR04 module is drawn enlarged for legibility
// (PCB 13 cm wide, transducer cans Ø3.5 cm vs. the real ~16 mm cans on a
// ~45x20 mm board). Everything else — ruler, board, distances — is true cm.

const AXIS_Y_CM = 40;
const VISUAL_MIN_CM = 2; // mirrors tank3dMath sensor range gates (2..400 cm)
const VISUAL_MAX_CM = 400;
const FALLBACK_DIST_CM = 120; // framing-only distance while no target exists
const CONE_COLORS = { ok: 0x22d3ee, blind: 0xfb923c, far: 0xfb923c, unknown: 0x94a3b8 };
const PULSE_MS = 1600; // outbound leg + echo return leg
const AUTO_PING_MS = 2400;
const PULSE_POOL_SIZE = 3;

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function finitePositive(v, fallback) {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function resolveCalibration(sensorEmptyCm, sensorFullCm) {
  const emptyCm = finitePositive(sensorEmptyCm, 120);
  let fullCm = finitePositive(sensorFullCm, 20);
  if (fullCm >= emptyCm) fullCm = Math.max(0, emptyCm - 1);
  return { emptyCm, fullCm, span: Math.max(emptyCm - fullCm, 0.001) };
}

/**
 * Effective raw distance: testDistanceCm wins, then the measured distanceCm,
 * then a levelPercent-derived distance (via tank3dMath). Null when none finite.
 */
function resolveRawDistanceCm({ testDistanceCm, distanceCm, levelPercent, sensorEmptyCm, sensorFullCm }) {
  if (Number.isFinite(testDistanceCm)) return testDistanceCm;
  if (Number.isFinite(distanceCm)) return distanceCm;
  return waterDistanceCm({ levelPercent, sensorEmptyCm, sensorFullCm });
}

/** Dispose geometries/materials (and any maps) under a Three.js object. */
function disposeObject(root) {
  if (!root) return;
  root.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
    const mats = obj.material ? (Array.isArray(obj.material) ? obj.material : [obj.material]) : [];
    for (const mat of mats) {
      if (!mat) continue;
      if (mat.map) mat.map.dispose();
      mat.dispose();
    }
  });
}

/**
 * Builds the static bench rig (floor + ruler, sensor module on its stand,
 * target board group, beam cone, ping ring pool). The target group origin is
 * the board's front face centre (x=distance, y=AXIS_Y_CM, z=0); per-frame
 * code moves it along X. Returns the group plus the mutable refs.
 */
function buildBenchScene() {
  const group = new THREE.Group();
  group.name = 'UltrasonicBenchGroup';

  const floorMat = new THREE.MeshStandardMaterial({ color: 0x2b3a4f, roughness: 0.95, metalness: 0.05 });
  const standMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.5, metalness: 0.6 });
  const pcbBlueMat = new THREE.MeshStandardMaterial({ color: 0x1565d8, roughness: 0.4, metalness: 0.2 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0xd7dde6, roughness: 0.25, metalness: 0.9 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5, metalness: 0.2 });
  const boardMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.9,
    metalness: 0.02,
    transparent: true,
  });
  const boardBackMat = new THREE.MeshStandardMaterial({
    color: 0x64748b,
    roughness: 0.8,
    metalness: 0.1,
    transparent: true,
  });
  const crosshairMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.7, metalness: 0.1 });

  // Bench floor: top surface at y=0, spanning past the sensor stand and the
  // full 0..400 cm ruler/target travel.
  const floor = new THREE.Mesh(new THREE.BoxGeometry(500, 2, 190), floorMat);
  floor.position.set(195, -1, 0);
  group.add(floor);

  // Cheap fake contact shadow under the sensor stand (no shadow maps).
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(17, 40),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(-6, 0.08, 0);
  shadow.scale.set(1, 0.7, 1);
  shadow.renderOrder = 1;
  group.add(shadow);

  // Ruler along the floor: baseline x 0..400 at z=34, a tick across Z every
  // 10 cm (longer every 50 cm), plus a faint axis-projection line at z=0.
  const rulerPts = [];
  rulerPts.push(0, 0.12, 34, VISUAL_MAX_CM, 0.12, 34);
  rulerPts.push(0, 0.08, 0, VISUAL_MAX_CM, 0.08, 0);
  for (let d = 0; d <= VISUAL_MAX_CM + 0.001; d += 10) {
    const len = Math.round(d) % 50 === 0 ? 9 : 4.5;
    rulerPts.push(d, 0.12, 34, d, 0.12, 34 + len);
  }
  const rulerGeo = new THREE.BufferGeometry();
  rulerGeo.setAttribute('position', new THREE.Float32BufferAttribute(rulerPts, 3));
  const ruler = new THREE.LineSegments(
    rulerGeo,
    new THREE.LineBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.75 }),
  );
  ruler.renderOrder = 2;
  group.add(ruler);

  // --- Enlarged HC-SR04 schematic module on a stand, facing +X ---
  // Transducer front faces are flush with x=0 (the plane distances refer to);
  // cans sit at z=±3.1 so the beam axis (z=0, y=40) passes between them.
  const sensorGroup = new THREE.Group();
  sensorGroup.name = 'HcSr04Schematic';
  const base = new THREE.Mesh(new THREE.BoxGeometry(26, 2, 26), standMat);
  base.position.set(-6, 1, 0);
  sensorGroup.add(base);
  const post = new THREE.Mesh(new THREE.BoxGeometry(3, 37, 3), standMat);
  post.position.set(-6, 20.5, 0);
  sensorGroup.add(post);
  const clamp = new THREE.Mesh(new THREE.BoxGeometry(1.8, 4.5, 5), standMat);
  clamp.position.set(-5.2, AXIS_Y_CM, 0);
  sensorGroup.add(clamp);

  const pcb = new THREE.Mesh(new THREE.BoxGeometry(1.2, 9, 13), pcbBlueMat);
  pcb.position.set(-4, AXIS_Y_CM, 0);
  sensorGroup.add(pcb);
  const chip = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.8, 4.2), darkMat);
  chip.position.set(-3.15, AXIS_Y_CM + 3.1, 0);
  sensorGroup.add(chip);

  for (const dz of [-3.1, 3.1]) {
    const can = new THREE.Mesh(new THREE.CylinderGeometry(1.75, 1.75, 3.4, 28), metalMat);
    can.rotation.z = Math.PI / 2; // cylinder Y axis -> X axis (front face at x=0)
    can.position.set(-1.7, AXIS_Y_CM, dz);
    sensorGroup.add(can);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(1.75, 0.18, 10, 32), metalMat);
    rim.rotation.y = Math.PI / 2; // torus plane -> YZ plane, normal +X
    rim.position.set(-0.12, AXIS_Y_CM, dz);
    sensorGroup.add(rim);
    const face = new THREE.Mesh(new THREE.CircleGeometry(1.4, 28), darkMat);
    face.rotation.y = Math.PI / 2; // normal +X
    face.position.set(0.02, AXIS_Y_CM, dz);
    sensorGroup.add(face);
  }
  group.add(sensorGroup);

  // --- Flat target board (60x60 cm), perpendicular to the axis ---
  // Group origin = front-face centre; the board slab extends +X from there,
  // with a slightly larger dark backing, a crosshair/bullseye, legs and feet.
  const targetGroup = new THREE.Group();
  targetGroup.name = 'TargetBoard';
  targetGroup.position.set(FALLBACK_DIST_CM, AXIS_Y_CM, 0);
  const board = new THREE.Mesh(new THREE.BoxGeometry(3, 60, 60), boardMat);
  board.position.set(1.5, 0, 0);
  targetGroup.add(board);
  const boardBack = new THREE.Mesh(new THREE.BoxGeometry(1, 64, 64), boardBackMat);
  boardBack.position.set(3.5, 0, 0);
  targetGroup.add(boardBack);
  const crossV = new THREE.Mesh(new THREE.BoxGeometry(0.3, 60, 1.4), crosshairMat);
  crossV.position.set(-0.15, 0, 0);
  targetGroup.add(crossV);
  const crossH = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.4, 60), crosshairMat);
  crossH.position.set(-0.15, 0, 0);
  targetGroup.add(crossH);
  const bullseye = new THREE.Mesh(new THREE.RingGeometry(3, 3.7, 40), crosshairMat.clone());
  bullseye.rotation.y = Math.PI / 2;
  bullseye.position.set(-0.18, 0, 0);
  targetGroup.add(bullseye);
  for (const dz of [-20, 20]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(1.6, 40, 1.6), standMat);
    leg.position.set(2.8, -20, dz);
    targetGroup.add(leg);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(10, 1.2, 3), standMat);
    foot.position.set(2.8, -39.4, dz);
    targetGroup.add(foot);
  }
  const targetShadow = new THREE.Mesh(
    new THREE.CircleGeometry(34, 40),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.12, depthWrite: false }),
  );
  targetShadow.rotation.x = -Math.PI / 2;
  targetShadow.position.set(2, -AXIS_Y_CM + 0.15, 0);
  targetShadow.scale.set(1, 0.55, 1);
  targetShadow.renderOrder = 1;
  targetGroup.add(targetShadow);
  group.add(targetGroup);

  // Beam cone: unit open cylinder (small radius at local +Y top, radius 1 at
  // local -Y bottom) rotated so local +Y points along -X. Per frame it is
  // scaled x/z by coneRadiusCm(visualDist) and y by visualDist, centred at
  // x=visualDist/2 — apex at the sensor face, base circle on the target.
  const coneMat = new THREE.MeshBasicMaterial({
    color: CONE_COLORS.ok,
    transparent: true,
    opacity: 0.16,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 1, 1, 48, 1, true), coneMat);
  cone.rotation.z = Math.PI / 2;
  cone.position.set(FALLBACK_DIST_CM / 2, AXIS_Y_CM, 0);
  cone.renderOrder = 4;
  cone.visible = false;
  group.add(cone);

  // Ping ring pool: unit rings in the YZ plane (normal +X), scaled per frame
  // by the cone radius at the ring's current x. Slots are round-robin so
  // overlapping pings can be in flight at once.
  const pings = [];
  for (let i = 0; i < PULSE_POOL_SIZE; i += 1) {
    const mat = new THREE.MeshBasicMaterial({
      color: CONE_COLORS.ok,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.82, 1, 56), mat);
    ring.rotation.y = Math.PI / 2;
    ring.position.set(0, AXIS_Y_CM, 0);
    ring.renderOrder = 6;
    ring.visible = false;
    group.add(ring);
    pings.push(ring);
  }

  return { group, cone, coneMat, targetGroup, targetMats: [boardMat, boardBackMat], pings };
}

/**
 * Reframes the camera on a (changed) visual distance: OrbitControls target
 * becomes (dist/2, 30, 0) and the camera distance fits the sensor-to-target
 * span. The current view direction is preserved across reframes.
 */
function frameCamera(state, visualDistCm) {
  const { camera, controls } = state;
  if (!camera || !controls) return;
  const target = new THREE.Vector3(visualDistCm / 2, 30, 0);

  let dir;
  if (state.hasFramed) {
    dir = camera.position.clone().sub(controls.target);
    if (dir.lengthSq() < 1e-6) dir.set(0.22, 0.3, 1);
    dir.normalize();
  } else {
    dir = new THREE.Vector3(0.22, 0.3, 1).normalize();
  }

  const vHalf = THREE.MathUtils.degToRad((camera.fov || 42) / 2);
  const aspect = camera.aspect || 1;
  const hHalf = Math.atan(Math.tan(vHalf) * aspect);
  const fitHalf = Math.min(vHalf, hHalf);
  const extentHalf = Math.max(visualDistCm, 90) / 2 + 14;
  const camDist = (extentHalf / Math.tan(fitHalf)) * 1.12;

  camera.position.copy(target).addScaledVector(dir, camDist);
  camera.near = Math.max(0.5, camDist / 500);
  camera.far = camDist * 6 + 1000;
  camera.updateProjectionMatrix();

  controls.target.copy(target);
  controls.minDistance = Math.max(10, visualDistCm * 0.15);
  controls.maxDistance = Math.max(400, camDist * 2.2);
  controls.minPolarAngle = 0.1;
  controls.maxPolarAngle = Math.PI * 0.545; // keep the camera above the bench floor
  controls.update();

  state.hasFramed = true;
  state.framedDistCm = visualDistCm;
}

/** Starts the next pooled ping slot at `nowMs` and resets the auto-repeat clock. */
function startPulse(state, nowMs) {
  const idx = state.nextPulseSlot;
  state.pulseStartMs[idx] = nowMs;
  state.nextPulseSlot = (idx + 1) % PULSE_POOL_SIZE;
  state.nextAutoPingMs = nowMs + AUTO_PING_MS;
}

/** Steers board/cone/pings from the latest props; called once per rendered frame. */
function updateBenchFromProps(state, props, nowMs) {
  const bench = state.bench;
  if (!bench) return;
  const { cone, coneMat, targetGroup, targetMats, pings } = bench;

  const rawDistCm = resolveRawDistanceCm(props);
  const hasTarget = Number.isFinite(rawDistCm);
  const visualDistCm = hasTarget ? clampNum(rawDistCm, VISUAL_MIN_CM, VISUAL_MAX_CM) : FALLBACK_DIST_CM;
  const zone = zoneForDistance(rawDistCm);
  const isValid = props.valid !== false;
  const isStale = props.stale === true;
  const coneColor = CONE_COLORS[zone] ?? CONE_COLORS.unknown;

  targetGroup.visible = hasTarget;
  if (hasTarget) targetGroup.position.set(visualDistCm, AXIS_Y_CM, 0);
  for (const mat of targetMats) mat.opacity = isStale ? 0.55 : 1;

  cone.visible = hasTarget && zone !== 'unknown';
  if (cone.visible) {
    const radiusCm = Math.max(coneRadiusCm(visualDistCm) ?? 0, 0.001);
    cone.scale.set(radiusCm, Math.max(visualDistCm, 0.001), radiusCm);
    cone.position.set(visualDistCm / 2, AXIS_Y_CM, 0);
    coneMat.color.setHex(coneColor);
    coneMat.opacity = isStale || !isValid ? 0.06 : zone === 'ok' ? 0.16 : 0.12;
  }

  // Reduced motion: no travelling pulses — one static ring rests on the target.
  if (props.reducedMotion) {
    state.pendingPing = false;
    pings.forEach((ring, i) => {
      if (i === 0 && cone.visible) {
        const r = Math.max((coneRadiusCm(visualDistCm) ?? 0) * 0.78, 1);
        ring.position.set(Math.max(visualDistCm - 0.25, 0.15), AXIS_Y_CM, 0);
        ring.scale.set(r, r, r);
        ring.material.color.setHex(coneColor);
        ring.material.opacity = isStale ? 0.3 : 0.55;
        ring.visible = true;
      } else {
        ring.visible = false;
      }
    });
    return;
  }

  // Triggers: a queued manual ping (pingSignal changed), otherwise the 2.4 s
  // auto-repeat while the zone is ok. Either one consumes the next pool slot.
  if (hasTarget && zone !== 'unknown') {
    if (state.pendingPing) {
      startPulse(state, nowMs);
      state.pendingPing = false;
    } else if (isValid && zone === 'ok' && nowMs >= state.nextAutoPingMs) {
      startPulse(state, nowMs);
    }
  } else {
    state.pendingPing = false;
  }

  pings.forEach((ring, i) => {
    const startMs = state.pulseStartMs[i];
    if (startMs == null || !hasTarget || zone === 'unknown') {
      ring.visible = false;
      return;
    }
    const elapsedMs = nowMs - startMs;
    if (elapsedMs < 0 || elapsedMs > PULSE_MS) {
      state.pulseStartMs[i] = null;
      ring.visible = false;
      return;
    }
    // First half: outbound along the axis, ring radius follows the cone.
    // Second half: echo returning to the sensor, radius shrinks back.
    const phase = elapsedMs / PULSE_MS;
    let x;
    let opacity;
    if (phase < 0.5) {
      const q = phase / 0.5;
      x = visualDistCm * q;
      opacity = (1 - q * 0.35) * 0.85;
    } else {
      const q = (phase - 0.5) / 0.5;
      x = visualDistCm * (1 - q);
      opacity = (1 - q) * 0.8;
    }
    const radiusCm = Math.max(coneRadiusCm(Math.max(x, 0)) ?? 0, 1.15);
    ring.position.set(Math.max(x, 0.15), AXIS_Y_CM, 0);
    ring.scale.set(radiusCm, radiusCm, radiusCm);
    ring.material.color.setHex(coneColor);
    ring.material.opacity = opacity * (isStale ? 0.5 : 1) * (isValid ? 1 : 0.6);
    ring.visible = true;
  });
}

export default function UltrasonicBench3D({
  distanceCm = null,
  testDistanceCm = null,
  levelPercent = null,
  sensorEmptyCm = 120,
  sensorFullCm = 20,
  valid = true,
  stale = false,
  pingSignal = 0,
  autoRotate = false,
  className = '',
}) {
  const wrapRef = useRef(null);
  const stateRef = useRef(null);
  const propsRef = useRef(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e) => setReducedMotion(e.matches);
    setReducedMotion(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
    };
  }, []);

  // Latest props for the render loop (updated during render so the loop never
  // reads a stale closure; single-writer ref, no re-render triggered).
  propsRef.current = {
    distanceCm,
    testDistanceCm,
    levelPercent,
    sensorEmptyCm,
    sensorFullCm,
    valid,
    stale,
    autoRotate,
    reducedMotion,
  };

  const { emptyCm, fullCm } = resolveCalibration(sensorEmptyCm, sensorFullCm);
  const rawDistCm = resolveRawDistanceCm({
    testDistanceCm,
    distanceCm,
    levelPercent,
    sensorEmptyCm: emptyCm,
    sensorFullCm: fullCm,
  });
  const hasTarget = Number.isFinite(rawDistCm);
  const visualDistCm = hasTarget ? clampNum(rawDistCm, VISUAL_MIN_CM, VISUAL_MAX_CM) : FALLBACK_DIST_CM;
  const zone = zoneForDistance(rawDistCm);
  const zoneLabel = !hasTarget
    ? 'Tanpa data'
    : zone === 'blind'
      ? 'Zona buta'
      : zone === 'far'
        ? 'Di luar jangkauan'
        : zone === 'ok'
          ? 'Dalam jangkauan'
          : 'Tanpa data';

  // --- Renderer/scene lifecycle (create once, dispose fully on unmount) ---
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return undefined;

    let renderer;
    try {
      if (typeof window === 'undefined' || !window.WebGL2RenderingContext) {
        throw new Error('WebGL2 tidak tersedia');
      }
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
      if (typeof renderer.getContext === 'function' && !renderer.getContext()) {
        throw new Error('Konteks WebGL2 tidak tersedia');
      }
    } catch {
      setWebglFailed(true);
      return undefined;
    }

    let controls;
    let resizeObserver;
    let intersectionObserver;
    let scene;
    let camera;
    let envRT = null;
    let envTimer = null;
    const state = {
      bench: null,
      renderer: null,
      scene: null,
      camera: null,
      controls: null,
      hasFramed: false,
      framedDistCm: null,
      pendingPing: false,
      nextAutoPingMs: 0,
      nextPulseSlot: 0,
      pulseStartMs: [null, null, null],
      isVisible: true,
      disposed: false,
    };

    try {
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x000000, 0);
      if ('outputColorSpace' in renderer && THREE.SRGBColorSpace) {
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      }
      if (THREE.ACESFilmicToneMapping !== undefined) {
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
      }
      const canvas = renderer.domElement;
      canvas.style.display = 'block';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.classList.add('tp-bench-canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.setAttribute('tabindex', '-1');
      wrap.appendChild(canvas);

      scene = new THREE.Scene();
      scene.background = null;
      // PMREM environment (RoomEnvironment) untuk refleksi IBL kaleng transducer.
      // Bake DITUNDA setelah frame pertama agar pindah tab tidak tersendat;
      // generator dibuang langsung, envRT hidup seumur scene.
      envTimer = setTimeout(() => {
        if (state.disposed) return;
        let pmrem = null;
        try {
          pmrem = new THREE.PMREMGenerator(renderer);
          envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
          scene.environment = envRT.texture;
          if ('environmentIntensity' in scene) scene.environmentIntensity = 0.65;
          scene.traverse((o) => {
            const m = o.material;
            if (m) (Array.isArray(m) ? m : [m]).forEach((mm) => { if (mm) mm.needsUpdate = true; });
          });
        } catch {
          envRT = null; // environment is an enhancement; scene works without it
        } finally {
          pmrem?.dispose();
        }
      }, 60);
      camera = new THREE.PerspectiveCamera(42, 1, 1, 2000);

      const hemi = new THREE.HemisphereLight(0xffffff, 0x334155, 1.15);
      scene.add(hemi);
      const key = new THREE.DirectionalLight(0xffffff, 1.8);
      key.position.set(120, 220, 140);
      scene.add(key);
      const rim = new THREE.DirectionalLight(0x7dd3fc, 0.9);
      rim.position.set(-140, 120, -160);
      scene.add(rim);

      controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.enablePan = false;
      const initialProps = propsRef.current;
      controls.autoRotate = Boolean(initialProps?.autoRotate) && !initialProps?.reducedMotion;
      controls.autoRotateSpeed = 0.8;

      const resize = () => {
        if (state.disposed) return;
        const w = wrap.clientWidth || 600;
        const h = wrap.clientHeight || 400;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      };
      resize();
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(wrap);

      intersectionObserver = new IntersectionObserver(
        (entries) => {
          state.isVisible = entries.some((e) => e.isIntersecting);
        },
        { threshold: 0.05 },
      );
      intersectionObserver.observe(wrap);
      // document.hidden is re-checked every frame in the loop below.

      state.renderer = renderer;
      state.scene = scene;
      state.camera = camera;
      state.controls = controls;
      stateRef.current = state;

      renderer.setAnimationLoop(() => {
        if (state.disposed) return;
        // Paused offscreen / hidden tab: skip rendering entirely.
        if (!state.isVisible || document.hidden) return;
        controls.update();
        updateBenchFromProps(state, propsRef.current ?? {}, performance.now());
        renderer.render(scene, camera);
      });
    } catch {
      setWebglFailed(true);
      if (controls) controls.dispose();
      if (resizeObserver) resizeObserver.disconnect();
      if (intersectionObserver) intersectionObserver.disconnect();
      if (scene) disposeObject(scene);
      if (envTimer) clearTimeout(envTimer);
      if (envRT) envRT.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === wrap) wrap.removeChild(renderer.domElement);
      if (stateRef.current === state) stateRef.current = null;
      return undefined;
    }

    return () => {
      state.disposed = true;
      renderer.setAnimationLoop(null);
      if (resizeObserver) resizeObserver.disconnect();
      if (intersectionObserver) intersectionObserver.disconnect();
      if (controls) controls.dispose();
      if (scene) disposeObject(scene);
      if (envTimer) clearTimeout(envTimer);
      if (envRT) envRT.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === wrap) wrap.removeChild(renderer.domElement);
      if (stateRef.current === state) stateRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Build the (static-dimension) bench rig once the renderer exists ---
  useEffect(() => {
    const state = stateRef.current;
    if (!state || webglFailed || state.bench) return;
    const built = buildBenchScene();
    state.scene.add(built.group);
    state.bench = built;
  }, [webglFailed]);

  // --- Reframe hanya saat jarak visual berubah berarti (>5 cm dari framing terakhir) ---
  const lastFramedDistRef = useRef(null);
  useEffect(() => {
    const state = stateRef.current;
    if (!state || webglFailed) return;
    if (lastFramedDistRef.current != null && Math.abs(visualDistCm - lastFramedDistRef.current) <= 5) return;
    lastFramedDistRef.current = visualDistCm;
    frameCamera(state, visualDistCm);
  }, [visualDistCm, webglFailed]);

  // --- autoRotate follows the prop, suppressed under reduced motion ---
  useEffect(() => {
    const controls = stateRef.current?.controls;
    if (controls) controls.autoRotate = Boolean(autoRotate) && !reducedMotion;
  }, [autoRotate, reducedMotion]);

  // --- Queue a ping whenever pingSignal changes (never on mount) ---
  const prevPingSignalRef = useRef(pingSignal);
  useEffect(() => {
    if (prevPingSignalRef.current === pingSignal) return;
    prevPingSignalRef.current = pingSignal;
    const state = stateRef.current;
    if (state) state.pendingPing = true;
  }, [pingSignal]);

  const distanceText = formatCm(rawDistCm);

  return (
    <div
      className={`tp-bench-root${className ? ` ${className}` : ''}`}
      role="img"
      aria-label={`Bangku ultrasonik 3D: jarak ${distanceText}, ${zoneLabel}${
        stale ? ', data basi' : ''
      }${valid === false ? ', sinyal tidak valid' : ''}`}
    >
      <div className="tp-bench-wrap" ref={wrapRef} />
      {webglFailed ? (
        <div className="tp-fallback" role="status">
          <div className="tp-distance-lg">{distanceText}</div>
          <div className={`tp-bench-zone is-${zone}`}>{zoneLabel}</div>
          <div>Visualisasi 3D tidak tersedia di perangkat ini.</div>
        </div>
      ) : (
        <div className="tp-bench-overlay" aria-hidden="true">
          <div className="tp-distance-lg">{distanceText}</div>
          <div className={`tp-bench-zone is-${zone}`}>{zoneLabel}</div>
        </div>
      )}
    </div>
  );
}
