/**
 * Seeded RNG. Shuffles and coin flips must be reproducible so a game can be
 * replayed from its action log when debugging a rules dispute.
 */

export class Rng {
  constructor(seed = 1) {
    // SplitMix32 -- small, fast, good enough for shuffling.
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  next() {
    let z = (this.state += 0x9e3779b9) >>> 0;
    z = (z ^ (z >>> 16)) >>> 0;
    z = Math.imul(z, 0x21f0aaad) >>> 0;
    z = (z ^ (z >>> 15)) >>> 0;
    z = Math.imul(z, 0x735a2d97) >>> 0;
    return ((z ^ (z >>> 15)) >>> 0) / 4294967296;
  }

  /** Integer in [0, n). */
  int(n) {
    return Math.floor(this.next() * n);
  }

  /** Fisher-Yates, in place. */
  shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
  }

  pick(array) {
    return array.length ? array[this.int(array.length)] : undefined;
  }

  coinFlip() {
    return this.next() < 0.5;
  }
}
