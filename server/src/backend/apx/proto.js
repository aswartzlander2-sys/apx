// The apx wire protocol (what apxc speaks). SSH-like: the server proves itself with a long-term
// Ed25519 host key (the client pins it on first connect), both sides agree a fresh X25519 secret for
// every connection, and everything after the handshake is AES-256-GCM in length-prefixed frames.
//
//   client → server   "APX1" | client ephemeral X25519 public key (32)
//   server → client   "APX1" | server ephemeral public key (32) | host public key (32) | Ed25519 signature (64)
//                     signature covers "apx-handshake-v1" | client eph | server eph
//   keys              HKDF-SHA256(shared, salt = SHA256(transcript), info "apx c2s" / "apx s2c"), 32 bytes each
//   frame             u32 length | AES-256-GCM(nonce = 4 zero bytes | u64 counter) of: type (1) | payload
//   frame types       1 = JSON control message, 2 = terminal bytes, 3 = window size (u16 cols, u16 rows)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const T_JSON = 1, T_DATA = 2, T_SIZE = 3;
const MAGIC = Buffer.from('APX1');
const MAX_FRAME = 1 << 20;

// The server's host key: created once, kept in the data folder.
export function hostKey(dataDir) {
  const f = path.join(dataDir, 'apx_host_ed25519.pem');
  if (!fs.existsSync(f)) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const priv = crypto.createPrivateKey(fs.readFileSync(f));
  const pub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(-32);
  return { priv, pub, fingerprint: 'SHA256:' + crypto.createHash('sha256').update(pub).digest('base64').replace(/=+$/, '') };
}

const x25519Pub = (raw) => crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]), format: 'der', type: 'spki' });

// Wraps a raw socket: runs the server half of the handshake, then calls onFrame(type, payload).
export class SecureConn {
  constructor(sock, host, { onReady, onFrame, onClose }) {
    this.sock = sock; this.host = host; this.onFrame = onFrame; this.onClose = onClose; this.onReady = onReady;
    this.buf = Buffer.alloc(0); this.ready = false; this.sendN = 0n; this.recvN = 0n; this.closed = false;
    sock.setNoDelay?.(true);
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); try { this.#pump(); } catch (e) { this.close(); } });
    sock.on('close', () => this.#closed());
    sock.on('error', () => this.#closed());
    this.timer = setTimeout(() => { if (!this.ready) this.close(); }, 15000);
  }

  #closed() { if (this.closed) return; this.closed = true; clearTimeout(this.timer); this.onClose?.(); }

  #pump() {
    if (!this.ready) {
      if (this.buf.length < 36) return;
      if (!this.buf.subarray(0, 4).equals(MAGIC)) { this.sock.end('not an apx client\n'); return this.close(); }
      const cEph = this.buf.subarray(4, 36);
      this.buf = this.buf.subarray(36);
      const eph = crypto.generateKeyPairSync('x25519');
      const sEph = eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
      const transcript = Buffer.concat([Buffer.from('apx-handshake-v1'), cEph, sEph]);
      const sig = crypto.sign(null, transcript, this.host.priv);
      const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: x25519Pub(cEph) });
      const salt = crypto.createHash('sha256').update(transcript).digest();
      this.kIn = Buffer.from(crypto.hkdfSync('sha256', shared, salt, 'apx c2s', 32));
      this.kOut = Buffer.from(crypto.hkdfSync('sha256', shared, salt, 'apx s2c', 32));
      this.sock.write(Buffer.concat([MAGIC, sEph, this.host.pub, sig]));
      this.ready = true; clearTimeout(this.timer);
      this.onReady?.();
    }
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32BE(0);
      if (n > MAX_FRAME + 17) throw new Error('frame too large');
      if (this.buf.length < 4 + n) return;
      const ct = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      const nonce = Buffer.alloc(12); nonce.writeBigUInt64BE(this.recvN++, 4);
      const d = crypto.createDecipheriv('aes-256-gcm', this.kIn, nonce);
      d.setAuthTag(ct.subarray(ct.length - 16));
      const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      this.onFrame?.(pt[0], pt.subarray(1));
    }
  }

  send(type, payload) {
    if (!this.ready || this.closed) return;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    for (let i = 0; i === 0 || i < data.length; i += MAX_FRAME) {
      const part = Buffer.concat([Buffer.from([type]), data.subarray(i, i + MAX_FRAME)]);
      const nonce = Buffer.alloc(12); nonce.writeBigUInt64BE(this.sendN++, 4);
      const c = crypto.createCipheriv('aes-256-gcm', this.kOut, nonce);
      const ct = Buffer.concat([c.update(part), c.final(), c.getAuthTag()]);
      const len = Buffer.alloc(4); len.writeUInt32BE(ct.length);
      this.sock.write(Buffer.concat([len, ct]));
    }
  }
  json(obj) { this.send(T_JSON, JSON.stringify(obj)); }
  data(s) { this.send(T_DATA, Buffer.from(s)); }
  close() { try { this.sock.end(); this.sock.destroy(); } catch { /* gone */ } this.#closed(); }
}
