'use strict';
const { EventEmitter } = require('events');

let SerialPortClass = null;
function getSerialPort() {
  if (!SerialPortClass) {
    SerialPortClass = require('serialport').SerialPort;
  }
  return SerialPortClass;
}

class SerialSession extends EventEmitter {
  constructor(options) {
    super();
    const flow = options.flowControl || 'none';
    this.options = {
      path: options.path,
      baudRate: Number(options.baudRate) || 115200,
      dataBits: Number(options.dataBits) || 8,
      parity: ['none', 'even', 'odd', 'mark', 'space'].includes(options.parity) ? options.parity : 'none',
      stopBits: Number(options.stopBits) === 2 ? 2 : 1,
      rtscts: flow === 'rtscts',
      xon: flow === 'xonxoff',
      xoff: flow === 'xonxoff',
      localEcho: Boolean(options.localEcho),
      lineEnding: options.lineEnding === 'cr' ? '\r' : options.lineEnding === 'lf' ? '\n' : '\r\n'
    };
    this.port = null;
  }

  static async listPorts() {
    try {
      const SerialPort = getSerialPort();
      const ports = await SerialPort.list();
      return ports.map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer || '',
        serialNumber: p.serialNumber || '',
        vendorId: p.vendorId || '',
        productId: p.productId || '',
        label: p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path
      }));
    } catch (_) {
      return [];
    }
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (!this.options.path) return reject(new Error('COM / Serial port path is required'));
      let SerialPort;
      try {
        SerialPort = getSerialPort();
      } catch (e) {
        return reject(new Error(`SerialPort module unavailable: ${e.message}`));
      }

      const port = new SerialPort({
        path: this.options.path,
        baudRate: this.options.baudRate,
        dataBits: this.options.dataBits,
        parity: this.options.parity,
        stopBits: this.options.stopBits,
        rtscts: this.options.rtscts,
        xon: this.options.xon,
        xoff: this.options.xoff,
        autoOpen: false
      });
      this.port = port;

      port.open((err) => {
        if (err) return reject(err);
        resolve();
      });

      port.on('data', (chunk) => this.emit('data', chunk));
      port.on('close', () => this.emit('close'));
      port.on('error', (err) => this.emit('error', err));
    });
  }

  write(data) {
    if (!this.port || !this.port.isOpen) return;
    let payload = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (payload === '\r') payload = this.options.lineEnding;
    if (this.options.localEcho) {
      this.emit('data', Buffer.from(payload === '\r' || payload === '\n' ? '\r\n' : payload, 'utf8'));
    }
    this.port.write(payload);
  }

  setSignals(signals) {
    return new Promise((resolve, reject) => {
      if (!this.port || !this.port.isOpen) return reject(new Error('Serial port is not open'));
      this.port.set(signals, (err) => (err ? reject(err) : resolve()));
    });
  }

  resize() {}

  end() {
    if (this.port && this.port.isOpen) {
      try { this.port.close(); } catch (_) {}
    }
  }
}

module.exports = { SerialSession };
