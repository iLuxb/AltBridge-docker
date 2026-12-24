// bplist-parser 用到了这些 Buffer API，这里提供精简实现：
//   buffer.subarray()          —— Uint8Array 原生就有
//   buffer.toString('latin1')  —— 头部 'bplist0' 校验
//   buffer.toString('utf8'|'ucs2')
//   buffer.readDoubleBE(0) / readFloatBE(0)  —— parseReal / parseDate
//   Buffer.from(u8) / Buffer.isBuffer()
// 这里给一个只覆盖上述用法的精简实现，其余全部委托给 Uint8Array。

const DEC = new TextDecoder('utf-8', { fatal: false });
const DEC_LATIN1 = new TextDecoder('latin1');

export class Buf extends Uint8Array {
  toString(enc = 'utf8') {
    const e = String(enc).toLowerCase().replace('-', '');
    if (e === 'latin1' || e === 'binary') return DEC_LATIN1.decode(this);
    if (e === 'ucs2' || e === 'utf16le') {
      // 手动按小端 UTF-16 解码，避免依赖 TextDecoder 的 utf-16le 支持
      let s = '';
      for (let i = 0; i + 1 < this.length; i += 2) {
        s += String.fromCharCode(this[i] | (this[i + 1] << 8));
      }
      return s;
    }
    return DEC.decode(this);
  }

  readDoubleBE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getFloat64(offset, false);
  }

  readFloatBE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getFloat32(offset, false);
  }

  readUInt8(offset = 0) {
    return this[offset];
  }

  readUInt64BE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getBigUint64(offset, false);
  }

  subarray(begin, end) {
    return Buf.from(super.subarray(begin, end));
  }

  static from(x) {
    if (x instanceof Buf) return x;
    if (x instanceof Uint8Array) return new Buf(x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength));
    if (x && x.buffer) return new Buf(x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength));
    if (Array.isArray(x) || (x && typeof x.length === 'number')) return new Buf(x);
    return new Buf(0);
  }

  static isBuffer(x) {
    return x instanceof Buf || x instanceof Uint8Array;
  }
}
