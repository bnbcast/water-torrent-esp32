import * as THREE from 'three';

// Procedural canvas textures for the ultrasonic bench scene.
// Each factory returns a THREE.CanvasTexture, or null when no DOM
// canvas is available (e.g. importing this module under Node/SSR).
// Ownership: the caller owns the returned texture and must call
// texture.dispose() when it is no longer needed.

function makeCanvas(width, height) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function finishTexture(canvas, { repeatX = 1, repeatY = 1 } = {}) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  if (repeatX !== 1 || repeatY !== 1) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(repeatX, repeatY);
  }
  texture.needsUpdate = true;
  return texture;
}

/**
 * HC-SR04 front face: blue PCB gradient with white silkscreen.
 * Title "HC-SR04" large at top; pin labels VCC / Trig / Echo / GND
 * spaced along the bottom pin row with small pin-pad rectangles.
 * The Echo label is highlighted pale yellow (#fef08a), matching the
 * firmware-ldr LM393 silkscreen pattern; other labels are white.
 * Returns null when document/canvas is unavailable. Caller disposes.
 */
export function createSr04FaceTexture() {
  const canvas = makeCanvas(512, 256);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Blue PCB gradient: #0c5da1 (top) -> #074074 (bottom).
  const gradient = ctx.createLinearGradient(0, 0, 0, 256);
  gradient.addColorStop(0, '#0c5da1');
  gradient.addColorStop(1, '#074074');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 256);

  // Title silkscreen.
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 62px Arial, Helvetica, sans-serif';
  ctx.fillText('HC-SR04', 256, 78);

  ctx.font = 'bold 21px Arial, Helvetica, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText('ULTRASONIC  DISTANCE  MODULE', 256, 124);

  // Bottom pin row: labels above small pad rectangles.
  const pins = [
    { label: 'VCC', x: 76 },
    { label: 'Trig', x: 196 },
    { label: 'Echo', x: 316 },
    { label: 'GND', x: 436 },
  ];

  for (const pin of pins) {
    // Pin pad rectangle.
    ctx.fillStyle = '#dbe4ef';
    ctx.fillRect(pin.x - 15, 204, 30, 32);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.strokeRect(pin.x - 15, 204, 30, 32);
    ctx.fillStyle = '#074074';
    ctx.fillRect(pin.x - 5, 214, 10, 12);

    // Label.
    ctx.font = 'bold 26px Arial, Helvetica, sans-serif';
    ctx.fillStyle = pin.label === 'Echo' ? '#fef08a' : '#ffffff';
    ctx.fillText(pin.label, pin.x, 182);
  }

  // Pale-yellow highlight tick under the Echo label.
  ctx.fillStyle = '#fef08a';
  ctx.fillRect(316 - 34, 196, 68, 4);

  return finishTexture(canvas);
}

/**
 * Flat target board face: matte light board (#e8eaee) with a darker
 * border frame and center crosshair + concentric circle markings.
 * Returns null when document/canvas is unavailable. Caller disposes.
 */
export function createTargetFaceTexture() {
  const canvas = makeCanvas(512, 512);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#e8eaee';
  ctx.fillRect(0, 0, 512, 512);

  // Darker border frame.
  ctx.strokeStyle = '#8a94a3';
  ctx.lineWidth = 12;
  ctx.strokeRect(20, 20, 512 - 40, 512 - 40);
  ctx.strokeStyle = '#c3cad3';
  ctx.lineWidth = 3;
  ctx.strokeRect(34, 34, 512 - 68, 512 - 68);

  // Concentric circles around the center.
  ctx.strokeStyle = '#5b6774';
  for (const radius of [56, 112, 168]) {
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(256, 256, radius, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Center crosshair (full span inside the frame).
  ctx.strokeStyle = '#374151';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(44, 256);
  ctx.lineTo(512 - 44, 256);
  ctx.moveTo(256, 44);
  ctx.lineTo(256, 512 - 44);
  ctx.stroke();

  // Center dot.
  ctx.fillStyle = '#374151';
  ctx.beginPath();
  ctx.arc(256, 256, 9, 0, Math.PI * 2);
  ctx.fill();

  return finishTexture(canvas);
}

/**
 * Bench floor: subtle grid lines on #dfe3e8, tileable.
 * Repeat wrapping 8x2 (SRGB). Caller disposes.
 * Returns null when document/canvas is unavailable.
 */
export function createBenchFloorTexture() {
  const canvas = makeCanvas(512, 512);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#dfe3e8';
  ctx.fillRect(0, 0, 512, 512);

  // Minor grid every 64px (drawn at 0..448 so tiles wrap cleanly).
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i < 512; i += 64) {
    ctx.moveTo(i + 1, 0);
    ctx.lineTo(i + 1, 512);
    ctx.moveTo(0, i + 1);
    ctx.lineTo(512, i + 1);
  }
  ctx.stroke();

  // Major grid lines every 256px, slightly darker.
  ctx.strokeStyle = 'rgba(120, 135, 155, 0.45)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(1.5, 0);
  ctx.lineTo(1.5, 512);
  ctx.moveTo(0, 1.5);
  ctx.lineTo(512, 1.5);
  ctx.moveTo(256.5, 0);
  ctx.lineTo(256.5, 512);
  ctx.moveTo(0, 256.5);
  ctx.lineTo(512, 256.5);
  ctx.stroke();

  return finishTexture(canvas, { repeatX: 8, repeatY: 2 });
}
