// ============================================================
// Python 兼容随机数（MT19937 + CPython 的 seed / shuffle / sample 语义）
// 仅用于「同分可复现」：参考实现用 random.Random(int(期号)+20261226) 打乱 1..80，
// 再在打乱序列上稳定排序取前 20，最后用同一实例 sample 20 个作随机对照。
// 为了让 JS 与参考实现逐位一致，这里按 CPython 的算法原样复刻，不做任何简化。
// ============================================================

const N = 624
const M = 397
const MATRIX_A = 0x9908b0df
const UPPER_MASK = 0x80000000
const LOWER_MASK = 0x7fffffff

export class PyRandom {
  constructor(seed) {
    this.mt = new Uint32Array(N)
    this.mti = N
    this._seed(seed)
  }

  _initGenrand(s) {
    const mt = this.mt
    mt[0] = s >>> 0
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30)
      // 1812433253 * prev + i，按 32 位截断
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0
    }
    this.mti = N
  }

  _initByArray(key) {
    this._initGenrand(19650218)
    const mt = this.mt
    let i = 1
    let j = 0
    let k = Math.max(N, key.length)
    for (; k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30)
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0
      i++
      j++
      if (i >= N) {
        mt[0] = mt[N - 1]
        i = 1
      }
      if (j >= key.length) j = 0
    }
    for (k = N - 1; k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30)
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0
      i++
      if (i >= N) {
        mt[0] = mt[N - 1]
        i = 1
      }
    }
    mt[0] = 0x80000000
  }

  // 与 CPython random.seed(int) 一致：整数拆成 32 位小端字数组
  _seed(seed) {
    let n = Math.abs(Math.trunc(seed))
    const key = []
    if (n === 0) key.push(0)
    while (n > 0) {
      key.push(n % 4294967296)
      n = Math.floor(n / 4294967296)
    }
    this._initByArray(key)
  }

  _genrandUint32() {
    const mt = this.mt
    let y
    if (this.mti >= N) {
      let kk = 0
      for (; kk < N - M; kk++) {
        y = (mt[kk] & UPPER_MASK) | (mt[kk + 1] & LOWER_MASK)
        mt[kk] = mt[kk + M] ^ (y >>> 1) ^ (y & 1 ? MATRIX_A : 0)
      }
      for (; kk < N - 1; kk++) {
        y = (mt[kk] & UPPER_MASK) | (mt[kk + 1] & LOWER_MASK)
        mt[kk] = mt[kk + (M - N)] ^ (y >>> 1) ^ (y & 1 ? MATRIX_A : 0)
      }
      y = (mt[N - 1] & UPPER_MASK) | (mt[0] & LOWER_MASK)
      mt[N - 1] = mt[M - 1] ^ (y >>> 1) ^ (y & 1 ? MATRIX_A : 0)
      this.mti = 0
    }
    y = mt[this.mti++]
    y ^= y >>> 11
    y ^= (y << 7) & 0x9d2c5680
    y ^= (y << 15) & 0xefc60000
    y ^= y >>> 18
    return y >>> 0
  }

  // random.getrandbits(k)
  getrandbits(k) {
    if (k === 0) return 0
    if (k <= 32) return this._genrandUint32() >>> (32 - k)
    let result = 0
    let shift = 0
    let remaining = k
    while (remaining > 0) {
      const take = Math.min(32, remaining)
      const word = this._genrandUint32() >>> (32 - take)
      result += word * Math.pow(2, shift)
      shift += take
      remaining -= take
    }
    return result
  }

  // random._randbelow(n)
  _randbelow(n) {
    if (n <= 0) return 0
    const k = n.toString(2).length
    let r = this.getrandbits(k)
    while (r >= n) r = this.getrandbits(k)
    return r
  }

  // random.shuffle(list)
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this._randbelow(i + 1)
      const t = arr[i]
      arr[i] = arr[j]
      arr[j] = t
    }
    return arr
  }

  // random.sample(list, k)（CPython 在 n <= setsize 时走 pool 分支）
  sample(list, k) {
    const n = list.length
    if (k < 0 || k > n) throw new RangeError('sample larger than population')
    const pool = list.slice()
    const result = new Array(k)
    for (let i = 0; i < k; i++) {
      const j = this._randbelow(n - i)
      result[i] = pool[j]
      pool[j] = pool[n - i - 1]
    }
    return result
  }
}

/** 参考实现约定：每个目标期号一套独立的打乱序列与随机对照 */
export function tieOrderFor(code) {
  const rnd = new PyRandom(Number(code) + 20261226)
  const order = rnd.shuffle(Array.from({ length: 80 }, (_, i) => i + 1))
  const control = rnd.sample(order.slice(), 20)
  return { order, control, rnd }
}
