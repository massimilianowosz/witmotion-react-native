/**
 * WitMotion BLE Parser for React Native
 *
 * Parses packets according to the official WIT Standard Protocol.
 * Supports:
 *   - Standard packets (0x50–0x5A, 11 bytes with checksum)
 *   - Combined packets 0x61 (20 bytes without checksum, or fragmented)
 *   - Register packets 0x71 (20 or 22 bytes, depending on firmware version)
 *
 * Reference: WitMotion SDK / WT901BLECL Datasheet
 */

export type WitData = {
  acc?: { x: number; y: number; z: number };        // m/s²
  gyro?: { x: number; y: number; z: number };       // °/s
  angle?: { roll: number; pitch: number; yaw: number }; // degrees
  mag?: { x: number; y: number; z: number };        // raw magnetometer
  quat?: { w: number; x: number; y: number; z: number }; // unitless quaternion
  temp?: number; // Celsius
};

/** 
 * Register codes for 0x71 packets (mirroring the official SDK).
 * Extend this enum if your device firmware provides additional registers.
 */
export enum WitReg {
  Quaternion   = 0x00,
  Magnetometer = 0x01,
  Temperature  = 0x02,
  // Add more registers here if needed
}

export class WitStreamParser {
  private buf: number[] = [];
  private comb61: number[] = [];
  onData?: (d: WitData) => void;

  push(bytes: Uint8Array) {
    for (const b of bytes) this.buf.push(b);

    while (this.buf.length >= 3) {
      if (this.buf[0] !== 0x55) { this.buf.shift(); continue; }
      const id = this.buf[1];

      // --- Combined packet 0x61 (20 bytes total, no checksum) ---
      if (id === 0x61) {
        if (this.buf.length >= 20) {
          const pkt = this.buf.slice(0, 20);
          this.decode61(pkt.slice(2, 20));
          this.buf.splice(0, 20);
          continue;
        }

        // Handle fragmented BLE notifications
        if (this.buf.length > 2) {
          let take = 0;
          for (let i = 2; i < this.buf.length; i++) {
            if (this.buf[i] === 0x55) break; // new header
            take++;
          }
          if (take > 0) {
            const chunk = this.buf.slice(2, 2 + take);
            this.comb61.push(...chunk);
            this.buf.splice(0, 2 + take);

            while (this.comb61.length >= 18) {
              const body = this.comb61.slice(0, 18);
              this.decode61(body);
              this.comb61 = this.comb61.slice(18);
            }
            continue;
          }
          break;
        }
        break;
      }

      // --- Standard packets 0x50–0x5A (11 bytes with checksum) ---
      if (id >= 0x50 && id <= 0x5A) {
        if (this.buf.length < 11) break;
        const pkt = this.buf.slice(0, 11);
        const sum = pkt.slice(0, 10).reduce((a, v) => (a + v) & 0xff, 0);
        if (sum !== pkt[10]) { this.buf.shift(); continue; }
        this.decodeStd(pkt);
        this.buf.splice(0, 11);
        continue;
      }

      // --- Register packets 0x71 (20 or 22 bytes) ---
      if (id === 0x71) {
        // Case with checksum (22 bytes)
        if (this.buf.length >= 22) {
          const pkt = this.buf.slice(0, 22);
          const sum = pkt.slice(0, 21).reduce((a, v) => (a + v) & 0xff, 0);
          if (sum === pkt[21]) {
            this.decode71(pkt.slice(2, 20)); // pass register+16 data bytes
            this.buf.splice(0, 22);
            continue;
          }
        }
        // Case without checksum (20 bytes, some BLE firmwares)
        if (this.buf.length >= 20) {
          const pkt = this.buf.slice(0, 20);
          this.decode71(pkt.slice(2, 20));
          this.buf.splice(0, 20);
          continue;
        }
        break;
      }

      // Unknown ID → resync
      this.buf.shift();
    }
  }

  private i16(lo: number, hi: number) {
    let v = (hi << 8) | lo;
    if (v & 0x8000) v -= 0x10000;
    return v;
  }

  private decode61(body18: number[]) {
    const i16 = (i: number) => this.i16(body18[i], body18[i + 1]);
    const g = 9.80665;

    const ax = (i16(0)  / 32768) * 16 * g;
    const ay = (i16(2)  / 32768) * 16 * g;
    const az = (i16(4)  / 32768) * 16 * g;
    const gx = (i16(6)  / 32768) * 2000;
    const gy = (i16(8)  / 32768) * 2000;
    const gz = (i16(10) / 32768) * 2000;
    const roll  = (i16(12) / 32768) * 180;
    const pitch = (i16(14) / 32768) * 180;
    const yaw   = (i16(16) / 32768) * 180;

    const out: WitData = {
      acc: { x: ax, y: ay, z: az },
      gyro: { x: gx, y: gy, z: gz },
      angle: { roll, pitch, yaw },
    };
    this.onData?.(out);
  }

  private decodeStd(pkt11: number[]) {
    const id = pkt11[1];
    const p = (i: number) => pkt11[2 + i];
    const i16 = (i: number) => this.i16(p(i), p(i + 1));

    const out: WitData = {};
    switch (id) {
      case 0x51: { // ACC
        const g = 9.80665;
        out.acc = {
          x: (i16(0) / 32768) * 16 * g,
          y: (i16(2) / 32768) * 16 * g,
          z: (i16(4) / 32768) * 16 * g,
        };
        break;
      }
      case 0x52: { // GYRO
        out.gyro = {
          x: (i16(0) / 32768) * 2000,
          y: (i16(2) / 32768) * 2000,
          z: (i16(4) / 32768) * 2000,
        };
        break;
      }
      case 0x53: { // ANGLE
        out.angle = {
          roll:  (i16(0) / 32768) * 180,
          pitch: (i16(2) / 32768) * 180,
          yaw:   (i16(4) / 32768) * 180,
        };
        break;
      }
      case 0x54: { // MAG
        out.mag = { x: i16(0), y: i16(2), z: i16(4) };
        break;
      }
      case 0x59: { // QUAT
        out.quat = {
          w: i16(0) / 32768,
          x: i16(2) / 32768,
          y: i16(4) / 32768,
          z: i16(6) / 32768,
        };
        break;
      }
      default: break;
    }
    if (out.acc || out.gyro || out.angle || out.mag || out.quat) {
      this.onData?.(out);
    }
  }

  private decode71(data18: number[]) {
    const reg = data18[0];
    const i16 = (i: number) => this.i16(data18[i], data18[i + 1]);

    const out: WitData = {};

    switch (reg) {
      case WitReg.Quaternion:
        out.quat = {
          w: i16(2) / 32768,
          x: i16(4) / 32768,
          y: i16(6) / 32768,
          z: i16(8) / 32768,
        };
        break;
      case WitReg.Magnetometer:
        out.mag = {
          x: i16(2),
          y: i16(4),
          z: i16(6),
        };
        break;
      case WitReg.Temperature:
        out.temp = i16(2) / 100;
        break;
      default:
        if (__DEV__) console.log('Unhandled 0x71 register:', reg, data18);
        break;
    }

    if (out.acc || out.gyro || out.angle || out.mag || out.quat || out.temp !== undefined) {
      this.onData?.(out);
    }
  }
}
