import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_FRAME_BYTES = 150 * 1024 * 1024; // 150 MiB safety cap (base64 attachments up to 100 MiB total)

export function computeAcceptKey(secWebSocketKey) {
  return createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`).digest('base64');
}

export function encodeFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer);
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

export class SimpleWebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragments = [];
    this.fragmentBytes = 0;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#markClosed(1006, 'socket closed'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this.#markClosed(1006, err.message);
    });
  }

  get isOpen() {
    return !this.closed && !this.socket.destroyed;
  }

  sendText(text) {
    if (!this.isOpen) return false;
    const frame = encodeFrame(0x01, Buffer.from(text, 'utf8'));
    this.socket.write(frame);
    return true;
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = '') {
    if (!this.isOpen) return false;
    this.socket.write(encodeFrame(0x09, Buffer.from(payload, 'utf8')));
    return true;
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this.socket.write(encodeFrame(0x08, body));
    } catch {
      // ignore write errors during close
    }
    this.socket.end();
    this.emit('close', code, reason);
  }

  #markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];
      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameTotal = offset + maskLen + payloadLen;
      if (this.buffer.length < frameTotal) return;

      let payload = this.buffer.subarray(offset + maskLen, frameTotal);
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.buffer = this.buffer.subarray(frameTotal);
      this.#handleFrame(fin, opcode, payload);
    }
  }

  #handleFrame(fin, opcode, payload) {
    // Control frames (ping / pong / close)
    if (opcode === 0x08) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.close(code, reason);
      return;
    }
    if (opcode === 0x09) {
      if (this.isOpen) {
        this.socket.write(encodeFrame(0x0a, payload));
      }
      return;
    }
    if (opcode === 0x0a) {
      this.emit('pong', payload);
      return;
    }

    // Data frames (text / binary / continuation)
    if (opcode === 0x01 || opcode === 0x02) {
      if (fin) {
        if (opcode === 0x01) {
          this.emit('message', payload.toString('utf8'));
        }
      } else {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
      }
      return;
    }

    if (opcode === 0x00 && this.fragmentOpcode !== null) {
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > MAX_FRAME_BYTES) {
        this.fragmentOpcode = null;
        this.fragments = [];
        this.fragmentBytes = 0;
        this.close(1009, 'Message too big');
        return;
      }
      this.fragments.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragmentOpcode = null;
        this.fragments = [];
        this.fragmentBytes = 0;
        if (op === 0x01) {
          this.emit('message', combined.toString('utf8'));
        }
      }
    }
  }
}

export function upgradeToWebSocket(req, socket, head, protocol = null) {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = computeAcceptKey(key.trim());
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n'
  ].join('\r\n');

  socket.write(headers);
  const ws = new SimpleWebSocket(socket);
  if (head && head.length > 0) {
    socket.emit('data', head);
  }
  return ws;
}
