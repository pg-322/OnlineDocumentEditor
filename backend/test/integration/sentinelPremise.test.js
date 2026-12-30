// B2 step 1 — is a REDIS-held fencing authority safe across Sentinel failover? (Real redis-server + real Sentinels.)
// This does not test the application: it establishes the premise the application's design must survive. It shows that an
// acknowledged lock key and an acknowledged INCR counter can be lost by a Sentinel promotion, and that the counter can then
// hand out the SAME value again. Therefore no Redis-only token can be a fencing authority; see PHASE_5B_VERIFICATION.md.
const test = require("node:test")
const assert = require("node:assert/strict")
const { RedisSentinel, available, until } = require("../helpers/redisSentinel")

if (!available()) {
  test("sentinel premise", { skip: "SKIPPED: needs redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

test("Redis INCR/lock state acknowledged by the primary is lost in a Sentinel failover", { timeout: 120000 }, async (t) => {
  const rs = new RedisSentinel()
  t.after(() => rs.stop())
  await rs.start()
  const evidence = {}
  const p0 = rs.nodes[0].port

  // 1. fencing counter advanced to 5 and replicated everywhere
  for (let i = 1; i <= 5; i++) await rs.cmd(0, ["INCR", "fence:doc"])
  assert.equal(await rs.cmd(0, ["WAIT", "2", "2000"]), 2, "5 is on both replicas")

  // 2. make the next writes exist ONLY on the primary: the replicas are down while they are written.
  //    (SIGSTOP is not enough: bytes already in socket buffers are applied after SIGCONT.)
  await rs.kill(1)
  await rs.kill(2)
  const tokenA = await rs.cmd(0, ["INCR", "fence:doc"]) // backend A is granted fencing token N = 6 ...
  assert.equal(await rs.cmd(0, ["SET", "ode:lock:doc", "owner-A", "NX", "PX", "600000"]), "OK") // ... and the lock
  const replicasThatAcked = await rs.cmd(0, ["WAIT", "1", "300"]) // 0 => nobody else has it
  evidence.tokenA = tokenA
  evidence.replicasThatAckedN = replicasThatAcked
  assert.equal(tokenA, 6)
  assert.equal(replicasThatAcked, 0, "token N and the lock were acknowledged by the primary but replicated to NO replica")

  // 3. the primary dies; the replicas come back; a Sentinel promotes one of them
  await rs.kill(0)
  await rs.restart(1)
  await rs.restart(2)
  const failover = await rs.waitForNewPrimary(p0)
  evidence.failover = failover
  // Sentinels converge a moment apart: wait (bounded) until ALL THREE have logged the switch, then assert from their own logs.
  await until(() => rs.switchMasterCount() >= 3, 15000, "all 3 sentinels to log +switch-master")
  assert.equal(rs.switchMasterCount(), 3, "the sentinel processes (not this test) logged +switch-master")

  // 4. backend B acquires the lock on the promoted primary and is granted a fencing token
  const lockOwner = await rs.cmd(failover.index, ["GET", "ode:lock:doc"])
  const tokenB = await rs.cmd(failover.index, ["INCR", "fence:doc"])
  const gotLock = await rs.cmd(failover.index, ["SET", "ode:lock:doc", "owner-B", "NX", "PX", "600000"])
  evidence.lockOwnerAfterFailover = lockOwner
  evidence.tokenB = tokenB
  evidence.bGotLock = gotLock
  assert.equal(lockOwner, null, "the promoted primary does not know that A holds the lock")
  assert.equal(gotLock, "OK", "B acquires the lock while A still believes it holds it")
  assert.equal(tokenB, 5 + 1, "B is granted token 6 — equal to A's token N: an INCR fencing token is NOT monotonic across failover")
  assert.ok(tokenB <= tokenA, "this is exactly the sequence in the B2 brief: B's token <= A's token")

  // 5. the old primary returns (its AOF still holds token 6 and A's lock) and must be demoted, its data discarded
  await rs.restart(0)
  const early = await rs.infoRepl(0)
  evidence.oldPrimaryRoleOnReturn = early.role
  await rs.waitForReplicaSynced(0, 40000)
  assert.equal(await rs.cmd(0, ["GET", "ode:lock:doc"]), "owner-B", "after resync the old primary holds B's state; A's lock is gone")
  assert.equal(await rs.cmd(0, ["GET", "fence:doc"]), "6")
  console.log("PREMISE EVIDENCE " + JSON.stringify(evidence))
})
