#!/usr/bin/env node
/**
 * Zero-dependency HTTPS static server.
 *
 * WebXR only runs in a secure context, so loading the game on Apple Vision Pro
 * over your LAN requires TLS. This generates a self-signed certificate (via the
 * openssl that ships with macOS) covering this machine's LAN IP, then serves the
 * folder it lives in.
 *
 *   node server.js [port]
 *   node server.js [port] --http   plain HTTP, for fronting with ngrok
 *
 * In --http mode TLS is somebody else's job: ngrok terminates it and hands the
 * page a real certificate, which is nicer on Vision Pro than the self-signed warning.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const CERT_DIR = path.join(ROOT, 'certs');
const KEY_FILE = path.join(CERT_DIR, 'key.pem');
const CRT_FILE = path.join(CERT_DIR, 'cert.pem');
const PLAIN = process.argv.includes('--http');
const PORT = Number(process.argv.find((a) => /^\d+$/.test(a)) || (PLAIN ? 8080 : 8443));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  // 3D assets. Without these the glTF's textures go out as octet-stream, which
  // can fail the image decode and reject the whole model parse.
  '.gltf': 'model/gltf+json',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
};

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

function ensureCert() {
  if (fs.existsSync(KEY_FILE) && fs.existsSync(CRT_FILE)) return;

  fs.mkdirSync(CERT_DIR, { recursive: true });
  const ips = lanAddresses();
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map((ip) => `IP:${ip}`)].join(',');

  console.log('Generating a self-signed certificate for:', san);
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', KEY_FILE,
      '-out', CRT_FILE,
      '-days', '825',
      '-subj', `/CN=${ips[0] || 'localhost'}`,
      '-addext', `subjectAltName=${san}`,
    ],
    { stdio: 'inherit' }
  );
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';

  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT)) return send(res, 403, 'Forbidden');

  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  });
}

let server;
if (PLAIN) {
  server = http.createServer(handler);
} else {
  ensureCert();
  server = https.createServer({ key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CRT_FILE) }, handler);
}

server.listen(PORT, '0.0.0.0', () => {
  const scheme = PLAIN ? 'http' : 'https';
  console.log('\n  Web-Slinger — WebXR\n');
  console.log(`  local     ${scheme}://localhost:${PORT}/`);

  if (PLAIN) {
    console.log(`\n  Plain HTTP — front it with:  ngrok http ${PORT}`);
    console.log('  Open the https:// URL ngrok prints on the headset.\n');
  } else {
    for (const ip of lanAddresses()) console.log(`  headset   https://${ip}:${PORT}/`);
    console.log(
      '\n  On Vision Pro the certificate is self-signed, so Safari will warn once:\n' +
        '  tap "Show Details" -> "visit this website" to continue.\n'
    );
  }
});
