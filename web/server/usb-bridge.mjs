// Local USB serial bridge for Vite dev: ESP32 (CH340, 115200) <-> ws://127.0.0.1:8787
//
// Jalankan bersama Vite dev server di terminal terpisah:
//   npm run dev        # dashboard di http://127.0.0.1:5173
//   npm run dev:usb    # bridge ini
//
// Dashboard dev otomatis terhubung ke bridge ini: baris log serial device
// muncul di panel Log Serial, dan tombol Ping/Cek WiFi/Cek MQTT/Listrik/Sensor
// mengirim perintah lewat kabel USB (bukan MQTT, bukan simulasi).
// Port argumen opsional: node server/usb-bridge.mjs COM5  (default: auto-deteksi CH340)

import { SerialPort } from 'serialport';
import { WebSocketServer } from 'ws';

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 8787);
const BAUD_RATE = 115200;
const RETRY_MS = 3000;

const wss = new WebSocketServer({ host: '127.0.0.1', port: BRIDGE_PORT });
console.log(`[bridge] ws://127.0.0.1:${BRIDGE_PORT} menunggu koneksi dashboard...`);

let port = null;
let buffer = '';
let lastDataAt = Date.now();
let retryTimer = null;
let opening = false;
let hasPulsed = false;
const recentLines = [];

function broadcast(obj) {
  const payload = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
}

function sendStatus() {
  broadcast({ type: 'status', serialConnected: Boolean(port?.isOpen), path: port?.path || null });
}

function pushLine(line) {
  const clean = line.trim();
  if (!clean) return;
  recentLines.push(clean);
  if (recentLines.length > 100) recentLines.shift();
  console.log(clean);
  broadcast({ type: 'log', line: clean });
}

async function findPortPath() {
  const wanted = process.argv[2] || process.env.USB_PORT;
  if (wanted) return wanted;
  const list = await SerialPort.list();
  const ch340 = list.find((p) => (p.vendorId || '').toLowerCase() === '1a86');
  if (ch340) return ch340.path;
  return null;  // hanya CH340 atau path eksplisit — jangan asal buka port pertama
}

async function resetPulse(p) {
  // Pulsa reset auto-reset CH340 (setara esptool default-reset) agar boot log tampil.
  try {
    await p.set({ dtr: false, rts: true });
    await new Promise((r) => setTimeout(r, 150));
    await p.set({ dtr: true, rts: false });
    console.log('[bridge] pulsa reset terkirim');
    return true;
  } catch {
    // Abaikan: tidak semua adapter mendukung perubahan sinyal.
    return false;
  }
}

async function openPort() {
  if (opening || port?.isOpen) return;
  opening = true;
  let path = null;
  try {
    path = await findPortPath();
  } catch {
    path = null;
  }
  if (!path) {
    console.log('[bridge] port serial ESP32 belum ditemukan, coba lagi...');
    opening = false;
    scheduleRetry();
    return;
  }
  try {
    port = new SerialPort({ path, baudRate: BAUD_RATE, autoOpen: false });
    port.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      lastDataAt = Date.now();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        pushLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    });
    const deadPort = port;
    const handleDead = (why) => {
      if (port !== deadPort) return;
      console.log(`[bridge] port mati (${why}), retry terjadwal`);
      port = null;
      buffer = '';
      try {
        deadPort.destroy();
      } catch {
        // sudah tertutup
      }
      sendStatus();
      scheduleRetry();
    };
    port.on('error', (err) => handleDead(err.message));
    port.on('close', () => handleDead('close'));
    await port.open();
    console.log(`[bridge] terbuka ${path} @${BAUD_RATE}`);
    sendStatus();
    if (!hasPulsed) {
      hasPulsed = await resetPulse(port);
    }
  } catch (err) {
    console.log(`[bridge] gagal membuka ${path}: ${err.message}`);
    try {
      port?.destroy();
    } catch {
      // abaikan
    }
    port = null;
    sendStatus();
    scheduleRetry();
  } finally {
    opening = false;
  }
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    openPort();
  }, RETRY_MS);
}

setInterval(() => {
  // Hanya flush sisa parsial yang sudah idle >250ms agar baris panjang
  // (PAYLOAD ~625 byte) tidak terpotong di tengah transmisi.
  if (buffer.trim() && Date.now() - lastDataAt > 250) {
    pushLine(buffer);
    buffer = '';
  }
}, 250).unref?.();

wss.on('connection', (ws) => {
  console.log('[bridge] dashboard terhubung');
  ws.send(JSON.stringify({ type: 'status', serialConnected: Boolean(port?.isOpen), path: port?.path || null }));
  for (const line of recentLines) ws.send(JSON.stringify({ type: 'log', line }));
  ws.on('message', (data) => {
    let cmd = '';
    try {
      const parsed = JSON.parse(data.toString());
      cmd = typeof parsed.cmd === 'string' ? parsed.cmd : '';
    } catch {
      cmd = data.toString();
    }
    cmd = cmd.replace(/[\r\n]+/g, ' ').trim();
    if (!cmd) return;
    if (port?.isOpen) {
      port.write(`${cmd}\n`, (err) => {
        if (err) {
          ws.send(
            JSON.stringify({
              type: 'log',
              line: `[000000][WARN ][USB  ] Gagal menulis ke serial (perintah tidak terkirim): ${err.message}`,
            }),
          );
        } else {
          console.log(`[bridge] >> ${cmd}`);
        }
      });
    } else {
      ws.send(
        JSON.stringify({
          type: 'log',
          line: '[000000][WARN ][USB  ] Perintah tidak terkirim: port serial ESP32 belum terhubung.',
        }),
      );
    }
  });
  ws.on('close', () => console.log('[bridge] dashboard terputus'));
});

openPort();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try {
      port?.close();
    } catch {
      // abaikan
    }
    wss.close(() => process.exit(0));
  });
}
