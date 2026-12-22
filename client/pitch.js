// Changes the pitch without the speed: two read heads move through a short delay line and fade into each other.
const GRAIN = 3072, SIZE = 8192;
class Pitch extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'ratio', defaultValue: 1, minValue: 0.0625, maxValue: 16, automationRate: 'k-rate' }]; }
  constructor() { super(); this.buf = [new Float32Array(SIZE), new Float32Array(SIZE)]; this.w = 0; this.phase = 0; }
  read(b, delay) { const at = (this.w - delay + SIZE) % SIZE, i = Math.floor(at), f = at - i; return b[i] * (1 - f) + b[(i + 1) % SIZE] * f; }
  process([input], [output], { ratio: [ratio] }) {
    const n = output[0].length;
    for (let i = 0; i < n; i++) {
      const x = this.phase, y = (x + 0.5) % 1;
      const gx = Math.sin(Math.PI * x) ** 2;
      for (let c = 0; c < output.length; c++) {
        const b = this.buf[Math.min(c, 1)];
        const s = input[Math.min(c, input.length - 1)]?.[i] ?? 0;
        if (c < 2) b[this.w] = s;
        output[c][i] = ratio === 1 ? s : this.read(b, 2 + x * GRAIN) * gx + this.read(b, 2 + y * GRAIN) * (1 - gx);
      }
      this.w = (this.w + 1) % SIZE;
      this.phase = (this.phase + (1 - ratio) / GRAIN) % 1;
      if (this.phase < 0) this.phase += 1;
    }
    return true;
  }
}
registerProcessor('pitch', Pitch);
