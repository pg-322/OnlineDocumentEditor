/** Small in-memory token bucket (per socket / per key). */
class TokenBucket {
  constructor({ capacity, refillPerSec }) {
    this.capacity = capacity
    this.refillPerSec = refillPerSec
    this.tokens = capacity
    this.last = Date.now()
  }
  /** Returns 0 when allowed, otherwise the ms to wait before retrying. */
  take(n = 1, now = Date.now()) {
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSec)
    this.last = now
    if (this.tokens >= n) {
      this.tokens -= n
      return 0
    }
    return Math.ceil(((n - this.tokens) / this.refillPerSec) * 1000)
  }
}
module.exports = { TokenBucket }
