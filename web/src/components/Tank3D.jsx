import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  BEAM_HALF_ANGLE_DEG,
  WALL_ECHO_RATIO,
  coneDiameterRatio,
  coneRadiusCm,
  formatCm,
  smoothStep,
  waterDistanceCm,
  zoneForDistance,
} from './tank3dMath.js';
import { formatLiterId } from '../lib/formatId.js';

// Scene units: 1 unit = 1 cm. The tank group is NOT scaled down; instead the
// camera is framed for centimetre-scale distances (tank ~76-120 units tall),
// which keeps every dimension below (sensor offsets, ruler ticks, beam
// radius from coneRadiusCm) directly in real centimetres.

const SENSOR_PROTRUDE_CM = 2; // transducer faces sit this far below the lid underside
const CONE_COLORS = { ok: 0x22d3ee, blind: 0xf87171, far: 0xfb923c, unknown: 0x94a3b8 };
const WATER_BLUE = 0x228be6;
const WATER_TOP_BLUE = 0x64b5ff;
const WATER_GREY = 0x64748b;
const WATER_TOP_GREY = 0x94a3b8;

function finitePositive(v, fallback) {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function resolveCalibration(sensorEmptyCm, sensorFullCm) {
  const emptyCm = finitePositive(sensorEmptyCm, 120);
  let fullCm = finitePositive(sensorFullCm, 20);
  if (fullCm >= emptyCm) fullCm = Math.max(0, emptyCm - 1);
  return { emptyCm, fullCm, span: Math.max(emptyCm - fullCm, 0.001) };
}

function formatPercent(v) {
  return `${v.toFixed(1).replace('.', ',')}%`;
}

function formatLiter(v) {
  // ml-aware + id-ID grouping, matching App formatVolume semantics.
  return formatLiterId(v);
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

function calibrationRing(radiusCm, colorHex, opacity) {
  const group = new THREE.Group();
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radiusCm, Math.max(0.18, radiusCm * 0.006), 8, 40),
    new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity, depthWrite: false }),
  );
  ring.rotation.x = Math.PI / 2;
  ring.renderOrder = 4;
  const disc = new THREE.Mesh(
    new THREE.RingGeometry(radiusCm * 0.55, radiusCm, 64),
    new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.05,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  );
  disc.rotation.x = -Math.PI / 2;
  disc.renderOrder = 3;
  group.add(ring, disc);
  return group;
}

/**
 * Builds the whole tank rig (transparent shell, water, lid, HC-SR04 + ESP32,
 * beam cone, echo ring, calibration rings, ruler) in centimetre units.
 * Returns the group plus the mutable parts the animation loop steers.
 */
function buildTankScene({ heightCm, radiusCm, emptyCm, fullCm }) {
  const H = heightCm;
  const r = radiusCm;
  const faceY = Math.max(H * 0.5, H - SENSOR_PROTRUDE_CM); // sensor face plane
  const sensorX = -r * 0.18;
  const sensorZ = r * 0.1;

  const group = new THREE.Group();
  group.name = 'Tank3DGroup';

  const tankMat = new THREE.MeshPhysicalMaterial({
    color: 0xbfe3f2,
    transparent: true,
    opacity: 0.15,
    roughness: 0.08,
    metalness: 0,
    clearcoat: 0.6,
    clearcoatRoughness: 0.25,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const bottomMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.8, metalness: 0.1 });
  const lidMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.45, metalness: 0.15 });
  const lidEdgeMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.35,
    metalness: 0.6,
    transparent: true,
    opacity: 0.85,
  });
  const pcbBlueMat = new THREE.MeshStandardMaterial({ color: 0x1565d8, roughness: 0.4, metalness: 0.2 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0xd7dde6, roughness: 0.25, metalness: 0.9 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5, metalness: 0.2 });
  const espMat = new THREE.MeshStandardMaterial({ color: 0x166534, roughness: 0.5, metalness: 0.1 });

  // Ground contact shadow (cheap fake, no shadow maps).
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(r * 1.55, 48),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.16, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -1.7;
  group.add(shadow);

  // Tank bottom (inner floor at y = 0) + transparent open-top wall.
  const bottom = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 1.6, 56), bottomMat);
  bottom.position.y = -0.8;
  group.add(bottom);

  const wall = new THREE.Mesh(new THREE.CylinderGeometry(r, r, H, 56, 1, true), tankMat);
  wall.position.y = H / 2;
  wall.renderOrder = 6;
  group.add(wall);

  // Top rim + two faint reinforcing ribs.
  for (const [ry, tube, opacity] of [
    [H, 0.35, 0.85],
    [H * 0.66, 0.22, 0.35],
    [H * 0.33, 0.22, 0.35],
  ]) {
    const ribMat = lidEdgeMat.clone();
    ribMat.opacity = opacity;
    const rib = new THREE.Mesh(new THREE.TorusGeometry(r, tube, 10, 40), ribMat);
    rib.rotation.x = Math.PI / 2;
    rib.position.y = ry;
    group.add(rib);
  }

  // Lid disc + raised cap.
  const lid = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.03, r * 1.03, 2.2, 56), lidMat);
  lid.position.y = H + 1.1;
  group.add(lid);
  const lidCap = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.55, r * 0.55, 1.2, 40), lidEdgeMat);
  lidCap.position.y = H + 2.8;
  group.add(lidCap);

  // HC-SR04: blue PCB under the lid, two metallic transducers pointing down,
  // faces flush with the sensor-face plane (faceY) the distances refer to.
  const sensorGroup = new THREE.Group();
  sensorGroup.position.set(sensorX, 0, sensorZ);
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(11, 0.9, 6.5), pcbBlueMat);
  pcb.position.y = faceY + 1.4;
  sensorGroup.add(pcb);
  const chip = new THREE.Mesh(new THREE.BoxGeometry(3, 0.5, 2), darkMat);
  chip.position.set(0, faceY + 0.7, 0);
  sensorGroup.add(chip);
  for (const dx of [-2.9, 2.9]) {
    const can = new THREE.Mesh(new THREE.CylinderGeometry(1.7, 1.85, 2.4, 20), metalMat);
    can.position.set(dx, faceY + 1.2, 0);
    sensorGroup.add(can);
    const face = new THREE.Mesh(new THREE.CircleGeometry(1.35, 20), darkMat);
    face.rotation.x = Math.PI / 2; // normal -Y (down)
    face.position.set(dx, faceY + 0.02, 0);
    sensorGroup.add(face);
  }
  group.add(sensorGroup);

  // Tiny ESP32 board on top of the lid, beside the sensor, for realism.
  const espGroup = new THREE.Group();
  espGroup.position.set(r * 0.42, H + 2.2, -r * 0.28);
  espGroup.rotation.y = -0.3;
  const espBoard = new THREE.Mesh(new THREE.BoxGeometry(10, 0.8, 6), espMat);
  espBoard.position.y = 0.4;
  espGroup.add(espBoard);
  const espShield = new THREE.Mesh(new THREE.BoxGeometry(4.5, 0.7, 4.5), metalMat);
  espShield.position.set(-1.5, 1.15, 0);
  espGroup.add(espShield);
  const espAntenna = new THREE.Mesh(new THREE.BoxGeometry(3, 0.4, 2), lidMat);
  espAntenna.position.set(3.2, 0.9, -1.5);
  espGroup.add(espAntenna);
  group.add(espGroup);

  // Water: unit-height open cylinder (origin at floor, scaled per frame) + top disc.
  const waterSideMat = new THREE.MeshPhysicalMaterial({
    color: WATER_BLUE,
    transparent: true,
    opacity: 0.5,
    roughness: 0.2,
    metalness: 0,
    depthWrite: false,
  });
  const waterSideGeo = new THREE.CylinderGeometry(r * 0.985, r * 0.985, 1, 48, 1, true);
  waterSideGeo.translate(0, 0.5, 0);
  const waterMesh = new THREE.Mesh(waterSideGeo, waterSideMat);
  waterMesh.renderOrder = 2;
  waterMesh.visible = false;
  group.add(waterMesh);

  const waterTopMat = new THREE.MeshStandardMaterial({
    color: WATER_TOP_BLUE,
    transparent: true,
    opacity: 0.85,
    roughness: 0.15,
    metalness: 0,
    emissive: 0x0b3d66,
    depthWrite: false,
  });
  const waterTop = new THREE.Mesh(new THREE.CircleGeometry(r * 0.985, 48), waterTopMat);
  waterTop.rotation.x = -Math.PI / 2;
  waterTop.renderOrder = 3;
  waterTop.visible = false;
  group.add(waterTop);

  // Beam cone: unit geometry (apex ~0 at top, radius 1 at bottom), scaled per frame.
  const coneMat = new THREE.MeshBasicMaterial({
    color: CONE_COLORS.ok,
    transparent: true,
    opacity: 0.15,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 1, 1, 40, 1, true), coneMat);
  cone.renderOrder = 4;
  cone.visible = false;
  group.add(cone);

  // Echo ring pulsing on the water surface under the beam axis.
  const echoMat = new THREE.MeshBasicMaterial({
    color: CONE_COLORS.ok,
    transparent: true,
    opacity: 0.6,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const echoRing = new THREE.Mesh(new THREE.RingGeometry(0.82, 1, 48), echoMat);
  echoRing.rotation.x = -Math.PI / 2;
  echoRing.renderOrder = 5;
  echoRing.visible = false;
  group.add(echoRing);

  // Idle dashed beam (shown until the first real reading arrives).
  const idleGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(sensorX, faceY, sensorZ),
    new THREE.Vector3(sensorX, 0.5, sensorZ),
  ]);
  const idleLine = new THREE.Line(
    idleGeo,
    new THREE.LineDashedMaterial({ color: 0x94a3b8, dashSize: 3, gapSize: 2, transparent: true, opacity: 0.7 }),
  );
  idleLine.computeLineDistances();
  idleLine.renderOrder = 4;
  group.add(idleLine);

  // Calibration planes: empty (sensorEmptyCm below the sensor face) and full.
  const emptyY = clampNum(faceY - emptyCm, 0, H);
  const fullY = clampNum(faceY - fullCm, 0, H);
  const emptyRing = calibrationRing(r * 0.98, 0xf87171, 0.5);
  emptyRing.position.y = Math.max(emptyY, 0.3);
  group.add(emptyRing);
  const fullRing = calibrationRing(r * 0.98, 0x34d399, 0.5);
  fullRing.position.y = Math.max(fullY, 0.3);
  group.add(fullRing);

  // Vertical ruler on the tank side: a tick every 10 cm (longer every 50 cm).
  const tickPts = [];
  const ang = 0.6;
  const dx = Math.sin(ang);
  const dz = Math.cos(ang);
  const outerAt = (y, len) => [dx * (r + 0.4 + len), y, dz * (r + 0.4 + len)];
  let prevOuter = null;
  for (let d = 0; d <= H + 0.001; d += 10) {
    const y = Math.min(d, H);
    const len = Math.round(d) % 50 === 0 ? 6 : 3.5;
    const inner = [dx * (r + 0.4), y, dz * (r + 0.4)];
    const outer = outerAt(y, len);
    tickPts.push(...inner, ...outer);
    // No vertical connector between ticks: it renders as a stray line
    // through the transparent shell when the camera orbits.
    prevOuter = outer;
    if (y >= H) break;
  }
  const rulerGeo = new THREE.BufferGeometry();
  rulerGeo.setAttribute('position', new THREE.Float32BufferAttribute(tickPts, 3));
  const ruler = new THREE.LineSegments(
    rulerGeo,
    new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.7 }),
  );
  ruler.renderOrder = 5;
  group.add(ruler);

  return {
    group,
    heightCm: H,
    radiusCm: r,
    faceY,
    sensorX,
    sensorZ,
    refs: { waterMesh, waterTop, waterSideMat, waterTopMat, cone, coneMat, echoRing, echoMat, idleLine },
  };
}

function frameCamera(camera, controls, heightCm, radiusCm) {
  const maxDim = Math.max(heightCm, radiusCm * 2);
  const dist = maxDim * 1.7;
  camera.near = Math.max(1, maxDim / 100);
  camera.far = dist * 12;
  camera.position.set(dist * 0.62, heightCm * 0.55 + dist * 0.38, dist * 0.78);
  camera.updateProjectionMatrix();
  controls.target.set(0, heightCm * 0.46, 0);
  controls.minDistance = maxDim * 0.55;
  controls.maxDistance = maxDim * 4.5;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = Math.PI * 0.545; // slightly below horizontal
  controls.update();
}

/** Steers water/cone/echo from the latest props; called once per rendered frame. */
function updateSceneFromProps(state, props, elapsedSec, dtSec) {
  const tank = state.tank;
  if (!tank) return;
  const { waterMesh, waterTop, waterSideMat, waterTopMat, cone, coneMat, echoRing, echoMat, idleLine } = tank.refs;
  const { emptyCm, fullCm } = resolveCalibration(props.sensorEmptyCm, props.sensorFullCm);

  const measuredCm = waterDistanceCm({
    levelPercent: props.levelPercent,
    distanceCm: props.distanceCm,
    sensorEmptyCm: emptyCm,
    sensorFullCm: fullCm,
  });
  const isValid = props.valid !== false;
  if (isValid && measuredCm != null) state.lastGoodDistCm = measuredCm;
  // Invalid signal: render the props distance greyed (below) when one is
  // supplied (e.g. held last-stable value on first load, where
  // lastGoodDistCm is still null); otherwise hold the last good level.
  // No numeric distance at all keeps the hold-last-good/idle path below.
  const targetDistCm = isValid ? measuredCm : measuredCm != null ? measuredCm : state.lastGoodDistCm;

  if (targetDistCm == null) {
    // Idle / no reading yet: keep any previous height, hide beam, show dashed line.
    idleLine.visible = state.currentDistCm == null;
  } else if (props.reducedMotion || state.currentDistCm == null) {
    state.currentDistCm = targetDistCm;
  } else {
    const alpha = clampNum(1 - Math.exp(-dtSec * 35), 0, 1);  // tau ~28ms: permukaan nyaris snap mengikuti bacaan baru
    state.currentDistCm = smoothStep(state.currentDistCm, targetDistCm, alpha);
    if (Math.abs(state.currentDistCm - targetDistCm) < 0.05) state.currentDistCm = targetDistCm;
  }

  const distCm = state.currentDistCm;
  idleLine.visible = distCm == null;
  if (distCm == null) {
    waterMesh.visible = false;
    waterTop.visible = false;
    cone.visible = false;
    echoRing.visible = false;
    return;
  }

  const waterTopY = tank.faceY - clampNum(distCm, 0, tank.faceY);
  const waterHeight = Math.max(waterTopY, 0);
  waterMesh.visible = waterHeight > 0.05;
  waterTop.visible = waterHeight > 0.05;
  waterMesh.scale.y = Math.max(waterHeight, 0.001);
  waterTop.position.set(0, waterTopY + 0.06, 0);
  waterSideMat.color.setHex(isValid ? WATER_BLUE : WATER_GREY);
  waterSideMat.opacity = isValid ? 0.5 : 0.32;
  waterTopMat.color.setHex(isValid ? WATER_TOP_BLUE : WATER_TOP_GREY);
  waterTopMat.opacity = isValid ? 0.85 : 0.5;

  const zone = zoneForDistance(distCm);
  if (!isValid || zone === 'unknown') {
    cone.visible = false;
    echoRing.visible = false;
    return;
  }

  const coneR =
    coneRadiusCm(distCm) ?? distCm * Math.tan((BEAM_HALF_ANGLE_DEG * Math.PI) / 180);
  cone.visible = distCm > 0.05;
  cone.scale.set(Math.max(coneR, 0.001), Math.max(distCm, 0.001), Math.max(coneR, 0.001));
  cone.position.set(tank.sensorX, tank.faceY - distCm / 2, tank.sensorZ);
  coneMat.color.setHex(CONE_COLORS[zone] ?? CONE_COLORS.ok);
  coneMat.opacity = props.stale ? 0.07 : zone === 'ok' ? 0.15 : 0.11;

  echoRing.visible = waterHeight > 0.2;
  if (echoRing.visible) {
    const baseR = Math.max(coneR, 1.2);
    if (props.reducedMotion) {
      const s = baseR * 0.75;
      echoRing.scale.set(s, s, s);
      echoMat.opacity = 0.45;
    } else {
      const phase = (elapsedSec % 1.6) / 1.6;
      const s = baseR * (0.35 + 0.65 * phase);
      echoRing.scale.set(s, s, s);
      echoMat.opacity = (1 - phase) * 0.65;
    }
    echoMat.color.setHex(CONE_COLORS[zone] ?? CONE_COLORS.ok);
    echoRing.position.set(tank.sensorX, waterTopY + 0.18, tank.sensorZ);
  }
}

export default function Tank3D({
  levelPercent = null,
  distanceCm = null,
  sensorEmptyCm = 120,
  sensorFullCm = 20,
  valid = true,
  stale = false,
  quality = null,
  volumeLiter = null,
  tankCapacityLiters = null,
  diameterCm = null,
  heightCm = null,
  autoRotate = true,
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
    levelPercent,
    distanceCm,
    sensorEmptyCm,
    sensorFullCm,
    valid,
    stale,
    autoRotate,
    reducedMotion,
  };

  const { emptyCm, fullCm, span } = resolveCalibration(sensorEmptyCm, sensorFullCm);
  const tankHeightCm = finitePositive(heightCm, emptyCm);
  // Fallback diameter from span, but never needle-thin when the span is
  // small (e.g. a fresh/wrong calibration): keep height:diameter sane.
  const tankRadiusCm = finitePositive(diameterCm, Math.max(span * 0.76, emptyCm * 0.55)) / 2;
  const dimsKey = `${tankHeightCm}|${tankRadiusCm}|${emptyCm}|${fullCm}`;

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
      tank: null,
      dimsKey: null,
      currentDistCm: null,
      lastGoodDistCm: null,
      isVisible: true,
      lastTickMs: null,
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
      canvas.classList.add('tank3d-canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.setAttribute('tabindex', '-1');
      wrap.appendChild(canvas);

      scene = new THREE.Scene();
      scene.background = null;
      // PMREM environment (RoomEnvironment) untuk refleksi IBL dinding transparan
      // + kaleng transducer. Bake DITUNDA setelah frame pertama agar pindah tab
      // tidak tersendat; generator dibuang langsung, envRT hidup seumur scene.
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
        const now = performance.now();
        const dtSec = state.lastTickMs == null ? 0.016 : clampNum((now - state.lastTickMs) / 1000, 0, 0.05);
        state.lastTickMs = now;
        if (state.disposed) return;
        // Paused offscreen / hidden tab: skip rendering entirely.
        if (!state.isVisible || document.hidden) return;
        controls.update();
        updateSceneFromProps(state, propsRef.current ?? {}, now / 1000, dtSec);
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

  // --- (Re)build the tank rig when its dimensions change ---
  useEffect(() => {
    const state = stateRef.current;
    if (!state || webglFailed) return;
    if (state.dimsKey === dimsKey && state.tank) return;
    if (state.tank) {
      state.scene.remove(state.tank.group);
      disposeObject(state.tank.group);
    }
    const built = buildTankScene({
      heightCm: tankHeightCm,
      radiusCm: tankRadiusCm,
      emptyCm,
      fullCm,
    });
    state.scene.add(built.group);
    state.tank = built;
    state.dimsKey = dimsKey;
    frameCamera(state.camera, state.controls, built.heightCm, built.radiusCm);
  }, [dimsKey, webglFailed, tankHeightCm, tankRadiusCm, emptyCm, fullCm]);

  // --- autoRotate follows the prop, suppressed under reduced motion ---
  useEffect(() => {
    const controls = stateRef.current?.controls;
    if (controls) controls.autoRotate = Boolean(autoRotate) && !reducedMotion;
  }, [autoRotate, reducedMotion]);

  // --- Overlay readouts ---
  const displayDistCm = waterDistanceCm({ levelPercent, distanceCm, sensorEmptyCm: emptyCm, sensorFullCm: fullCm });
  const hasData = displayDistCm != null;
  const levelShown = Number.isFinite(levelPercent)
    ? clampNum(levelPercent, 0, 100)
    : hasData
      ? clampNum(((emptyCm - displayDistCm) / span) * 100, 0, 100)
      : null;
  const zone = zoneForDistance(displayDistCm);
  const zoneLabel = !hasData
    ? 'Tanpa data'
    : zone === 'blind'
      ? 'Zona buta'
      : zone === 'far'
        ? 'Di luar jangkauan'
        : zone === 'ok'
          ? 'Dalam jangkauan'
          : 'Tanpa data';
  const volumeShown = Number.isFinite(volumeLiter)
    ? volumeLiter
    : Number.isFinite(tankCapacityLiters) && tankCapacityLiters > 0 && levelShown != null
      ? (levelShown / 100) * tankCapacityLiters
      : null;
  const isIdle = !hasData;
  const coneRatio = coneDiameterRatio(displayDistCm, diameterCm);
  const wallEchoRisk = zone === 'ok' && coneRatio != null && coneRatio > WALL_ECHO_RATIO;

  const readoutLines = (
    <>
      <div className={`tank3d-zone is-${zone}`}>{zoneLabel}</div>
      <div>{levelShown != null ? `${formatPercent(levelShown)} air` : '—% air'}</div>
      {volumeShown != null && <div>≈ {formatLiter(volumeShown)}</div>}
      {typeof quality === 'string' && quality && <div>Kualitas: {quality}</div>}
      {isIdle && <div>Menunggu data sensor…</div>}
      {valid === false && <span className="tank3d-badge">Sinyal tidak valid</span>}
      {stale && <span className="tank3d-badge">Data basi</span>}
      {wallEchoRisk && <div>Perhatian: jejak cone menyentuh dinding, rawan pantulan palsu</div>}
    </>
  );

  return (
    <div
      className={`tank3d-root${className ? ` ${className}` : ''}`}
      role="img"
      aria-label={`Tangki 3D: jarak ${formatCm(displayDistCm)}, ${zoneLabel}${
        levelShown != null ? `, level ${formatPercent(levelShown)}` : ''
      }`}
    >
      <div className="tank3d-canvas-wrap" ref={wrapRef} />
      {webglFailed ? (
        <div className="tank3d-fallback" role="status">
          <div className="tank3d-distance">{formatCm(displayDistCm)}</div>
          {readoutLines}
          <div>Visualisasi 3D tidak tersedia di perangkat ini.</div>
        </div>
      ) : (
        <div className="tank3d-overlay" aria-hidden="true">
          <div className="tank3d-distance">{formatCm(displayDistCm)}</div>
          {readoutLines}
        </div>
      )}
    </div>
  );
}
