import * as THREE from 'three';

// Pure Three.js builder for a flat ultrasonic target board (no React/DOM).
// Scene units: 1 unit = 1 cm, matching Tank3D.jsx.
//
// Orientation: the returned group is centred at the origin with the board in
// the XY plane and its front face toward +Z, so (widthCm x heightCm) spans
// X x Y and the board thickness runs along Z. The caller owns placement and
// orientation — e.g. a bench can rotate it about Y so the front faces -X
// (rotation.y = -PI/2 turns +Z onto -X) — and owns disposal: remove it from
// its parent and dispose every geometry/material via `group.traverse(...)`.

const BOARD_DEPTH_CM = 1.2;
const FRONT_Z_CM = BOARD_DEPTH_CM / 2; // board front face plane (z = +0.6)
const FRAME_THICKNESS_CM = 2; // in-plane width of each edge-frame strip
const FRAME_DEPTH_CM = 1.4; // slightly proud of the board's front/back faces
const CROSSHAIR_THICKNESS_CM = 0.5; // in-plane width of each crosshair arm
const CROSSHAIR_DEPTH_CM = 0.2; // protrudes 0.2 cm from the front face
const DISC_RADIUS_CM = 3;
const DISC_THICKNESS_CM = 0.3;

const BOARD_COLOR = 0xdfe3e8;
const FRAME_COLOR = 0x8a919c;
const ACCENT_COLOR = 0x007aff;

function finitePositive(v, fallback) {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Mesh with shadows off (shared by every part of the board). */
function boardMesh(geometry, material, name) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

function box(name, width, height, depth, material, x = 0, y = 0, z = 0) {
  const mesh = boardMesh(new THREE.BoxGeometry(width, height, depth), material, name);
  mesh.position.set(x, y, z);
  return mesh;
}

/**
 * Builds a flat target board centred at the origin, facing +Z.
 *
 * @param {{ widthCm?: number, heightCm?: number }} [options]
 *   Board face size in centimetres (defaults 60 x 60). Non-finite or
 *   non-positive values fall back to 60.
 * @returns {THREE.Group} Group named 'TargetBoard' holding, in order, the
 *   board panel, four edge-frame strips, two centre crosshair arms and the
 *   centre disc. Every mesh has castShadow/receiveShadow disabled. The
 *   caller positions/rotates the group and disposes it via traverse.
 */
export function buildTargetBoard({ widthCm = 60, heightCm = 60 } = {}) {
  const width = finitePositive(widthCm, 60);
  const height = finitePositive(heightCm, 60);

  const boardMat = new THREE.MeshStandardMaterial({
    color: BOARD_COLOR,
    roughness: 0.9,
    metalness: 0,
  });
  const frameMat = new THREE.MeshStandardMaterial({
    color: FRAME_COLOR,
    roughness: 0.75,
    metalness: 0,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: ACCENT_COLOR,
    roughness: 0.6,
    metalness: 0,
  });

  const group = new THREE.Group();
  group.name = 'TargetBoard';

  // Board panel: width x height in XY, 1.2 cm thick along Z.
  group.add(box('board', width, height, BOARD_DEPTH_CM, boardMat));

  // Edge frame: four thin strips inset into the board perimeter (top/bottom
  // span the full width; left/right sit between them, so corners don't overlap).
  const edgeInset = FRAME_THICKNESS_CM / 2;
  group.add(
    box('frameTop', width, FRAME_THICKNESS_CM, FRAME_DEPTH_CM, frameMat, 0, height / 2 - edgeInset),
    box('frameBottom', width, FRAME_THICKNESS_CM, FRAME_DEPTH_CM, frameMat, 0, -(height / 2 - edgeInset)),
    box(
      'frameLeft',
      FRAME_THICKNESS_CM,
      Math.max(height - FRAME_THICKNESS_CM * 2, 0),
      FRAME_DEPTH_CM,
      frameMat,
      -(width / 2 - edgeInset),
      0,
    ),
    box(
      'frameRight',
      FRAME_THICKNESS_CM,
      Math.max(height - FRAME_THICKNESS_CM * 2, 0),
      FRAME_DEPTH_CM,
      frameMat,
      width / 2 - edgeInset,
      0,
    ),
  );

  // Centre crosshair: half-length arms, flush against the front face
  // (centred at z = 0.7, back face on the board front plane z = 0.6).
  const crosshairZ = FRONT_Z_CM + CROSSHAIR_DEPTH_CM / 2;
  group.add(
    box('crosshairHorizontal', width * 0.5, CROSSHAIR_THICKNESS_CM, CROSSHAIR_DEPTH_CM, accentMat, 0, 0, crosshairZ),
    box('crosshairVertical', CROSSHAIR_THICKNESS_CM, height * 0.5, CROSSHAIR_DEPTH_CM, accentMat, 0, 0, crosshairZ),
  );

  // Centre disc: cylinder axis along Z (rotated 90 deg about X), r = 3 cm,
  // sitting over the crosshair centre on the front face.
  const disc = boardMesh(
    new THREE.CylinderGeometry(DISC_RADIUS_CM, DISC_RADIUS_CM, DISC_THICKNESS_CM, 32),
    accentMat,
    'centerDisc',
  );
  disc.rotation.x = Math.PI / 2;
  disc.position.set(0, 0, FRONT_Z_CM + DISC_THICKNESS_CM / 2);
  group.add(disc);

  return group;
}
