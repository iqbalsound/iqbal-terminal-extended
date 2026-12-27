'use strict';
const net = require('net');
const { EventEmitter } = require('events');

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const SE = 240;

const OPT_ECHO = 1;
const OPT_SGA = 3;
const OPT_TTYPE = 24;
const OPT_NAWS = 31;

class TelnetSession extends EventEmitter {
  constructor({ host, port = 23, cols = 80, rows = 24, termType = 'xterm-256color', timeout = 15000 }) {
    super();
    this.host = host;
    this.port = Number(port) || 23;
    this.cols = cols;
    this.rows = rows;
    this.termType = termType || 'xterm-256color';
    this.timeout = timeout;
    this.socket = null;
    this.nawsEnabled = false;
    this.pending = Buffer.alloc(0); // incomplete command from the previous TCP packet
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setTimeout(this.timeout);

      socket.once('connect', () => {
        socket.setTimeout(0);
        socket.write(Buffer.from([IAC, WILL, OPT_TTYPE, IAC, WILL, OPT_NAWS, IAC, DO, OPT_SGA]));
        done();
      });

      socket.once('timeout', () => {
        socket.destroy();
        done(new Error(`Connection timed out (${this.host}:${this.port})`));
      });

      socket.on('data', (chunk) => {
        const clean = this._processChunk(chunk);
        if (clean.length > 0) this.emit('data', clean);
      });

      socket.on('close', () => this.emit('close'));
      socket.on('error', (err) => {
        if (!settled) done(err);
        else this.emit('error', err);
      });
    });
  }

  _processChunk(chunk) {
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const out = [];
    let i = 0;
    while (i < buf.length) {
      if (buf[i] !== IAC) {
        out.push(buf[i++]);
        continue;
      }
      if (i + 1 >= buf.length) break;
      const cmd = buf[i + 1];
      if (cmd === IAC) {
        out.push(IAC);
        i += 2;
      } else if (cmd === DO || cmd === DONT || cmd === WILL || cmd === WONT) {
        if (i + 2 >= buf.length) break;
        this._handleOption(cmd, buf[i + 2]);
        i += 3;
      } else if (cmd === SB) {
        let end = i + 2;
        while (end < buf.length - 1 && !(buf[end] === IAC && buf[end + 1] === SE)) end++;
        if (end >= buf.length - 1) break;
        this._handleSubnegotiation(buf.subarray(i + 2, end));
        i = end + 2;
      } else {
        i += 2;
      }
    }
    this.pending = Buffer.from(buf.subarray(i));
    return Buffer.from(out);
  }

  _handleOption(cmd, opt) {
    if (!this.socket || this.socket.destroyed) return;
    if (cmd === DO) {
      if (opt === OPT_TTYPE || opt === OPT_NAWS || opt === OPT_SGA) {
        this.socket.write(Buffer.from([IAC, WILL, opt]));
        if (opt === OPT_NAWS) {
          this.nawsEnabled = true;
          this.resize(this.cols, this.rows);
        }
      } else {
        this.socket.write(Buffer.from([IAC, WONT, opt]));
      }
    } else if (cmd === WILL) {
      if (opt === OPT_ECHO || opt === OPT_SGA) {
        this.socket.write(Buffer.from([IAC, DO, opt]));
      } else {
        this.socket.write(Buffer.from([IAC, DONT, opt]));
      }
    }
  }

  _handleSubnegotiation(sub) {
    if (sub.length >= 2 && sub[0] === OPT_TTYPE && sub[1] === 1) {
      const termBuf = Buffer.from(this.termType, 'ascii');
      this.socket.write(Buffer.concat([Buffer.from([IAC, SB, OPT_TTYPE, 0]), termBuf, Buffer.from([IAC, SE])]));
    }
  }

  write(data) {
    if (!this.socket || this.socket.destroyed) return;
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    // RFC 854: a bare CR is sent as CR NUL (CR LF stays as is); literal 0xFF is doubled
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      out.push(raw[i]);
      if (raw[i] === IAC) out.push(IAC);
      else if (raw[i] === 13 && raw[i + 1] !== 10 && raw[i + 1] !== 0) out.push(0);
    }
    this.socket.write(Buffer.from(out));
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    if (this.nawsEnabled && this.socket && !this.socket.destroyed && cols > 0 && rows > 0) {
      this.socket.write(Buffer.from([
        IAC, SB, OPT_NAWS,
        (cols >> 8) & 0xff, cols & 0xff,
        (rows >> 8) & 0xff, rows & 0xff,
        IAC, SE
      ]));
    }
  }

  end() {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

module.exports = { TelnetSession };
