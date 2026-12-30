# Network-partition tests
**What is simulated.** Partitions are `iptables` DROP rules in the host's `DOCKER-USER` chain between the container IPs on the compose bridge (`ode_default`). They are *simulated* at the host firewall, not a real switch/VPC failure; containers keep running. Run as root on the Docker host (not rootless Docker, not a remote context). Every rule carries the comment `ode-partition`; each scenario self-checks (connect works before, fails after) and reports BLOCKED if the rule is ineffective (usually `bridge-nf-call-iptables=0`).

Run: `sudo deploy/external-verification/04-partition.sh` (`SCENARIOS=redis-primary,backend-mongo PARTITION_HOLD_S=25`). **Cleanup/fallback:** `sudo deploy/external-verification/partition-cleanup.sh` removes every `ode-partition` rule (the driver also does it on exit/Ctrl-C). `docker compose` volumes are never touched.

| Scenario id | Partition | Expected impact | Expected behaviour |
|---|---|---|---|
| `mongo-primary` | primary isolated from all containers | ~10 s write pause (election among 2) | new PRIMARY elected, writes resume, old primary rejoins as SECONDARY |
| `mongo-secondary` | one secondary isolated | none (2/3 majority) | writes keep flowing |
| `redis-primary` | Redis primary isolated | ~6-10 s coordination pause | Sentinel promotes a replica, writes resume, old primary demoted |
| `redis-replica` | one replica isolated | none | writes keep flowing, replica resyncs |
| `sentinel-quorum-loss` | 2 of 3 Sentinels, then the Redis primary | **no promotion possible**; coordination unavailable | master unchanged, writes fail closed (no false ack), full recovery after heal |
| `backend-mongo` | backend1 ↔ all Mongo members | backend1 not ready | `/ready` 503 on backend1, lb serves via backend2, rejoin after heal |
| `backend-redis` | backend1 ↔ Redis + Sentinels | backend1 not ready | same |

After every scenario (auto-asserted): stack healthy again without manual repair; writes resume; **every acknowledged write present exactly once** (a missing one = false durable acknowledgement); fence monotonic; revisions unique and restore epoch intact; a stale-epoch write is refused; clients reconnect (the test peers reopen sockets).

**Not covered:** asymmetric/flapping partitions, packet loss/latency (`tc netem`), multi-host networks, a partition between the load balancer and a backend, DNS failures. Add them as new scenarios if needed.
**Status of the harness:** validated against the substitute-image stack only (see PHASE6_RESUME.md); it has **never** run against shipped images.
