# Benchmark Evidence Ledger

This directory vendors the sanitized raw JSON benchmark logs backing the single-host and physical WAN tables and charts of Paper 1 (*Tiny Logs, Disposable State: Designing Interactive Systems for Distributed Topologies*). Per-frame latencies for the 90-tic Figure 6 filmstrip capture (`117.6 / 21.9 / 22.3 ms`) and the 240-tic native convergence / 150-frame adaptive check are summarized in the paper rather than stored per-frame in JSON.

## Single-Host Benchmarks (`data/single-host/`, Apple M4 Max)

| File | Scenario | Key Result |
| --- | --- | --- |
| `native-local.json` | Native C worker, 200 frames, unpaced (`n = 1`) | p50 `0.14 ms`, p95 `0.22 ms`, `200/200` exact |
| `full-local.json` | Full worker over Docker/HyperDHT (`n = 1`) | p50 `0.81 ms`, p95 `2.20 ms`, `120/120` exact |
| `split-building-paced.json` | Split `2 ms` RTT, 35 Hz paced (`n = 1`) | p50 `3.82 ms`, p95 `7.15 ms`, skew `0.17 ms`, `120/120` on-time |
| `split-region-paced.json` | Split `16 ms` RTT, 35 Hz paced (`n = 1`) | p50 `20.43 ms`, p95 `21.99 ms`, skew `0.29 ms`, `120/120` on-time |
| `split-cross-unpaced.json` | Split `2/100 ms` RTT, unpaced (`n = 1`) | p50 `105.54 ms`, skew `100.91 ms`, `120/120` exact |
| `split-cross-paced.json` | Split `2/100 ms` RTT, 35 Hz paced (`n = 1`) | p50 `104.13 ms`, p95 `316.25 ms`, `0/120` on-time |
| `recovery-cross.json` | Unpaced warm-spare switch at tic 61 (`n = 1`) | `120/120` exact |
| `recovery-cross-paced.json` | 35 Hz warm-spare switch at tic 61 (`n = 1`) | split p50 `104.68 ms` -> spare `4.43 ms` (`60/60` on-time), `120/120` exact |
| `quorum-failover.json` | 3-voter SQLite WAL quorum + `SIGKILL` at tic 60 (`n = 5` reps, recorded at `280c88f` after `synced_epoch` + atomic `/sessions/sync`) | commit p50 `1.41 ms`, p95 `1.84 ms`, fence+sync `6.79 ms`, replay `0.71 ms`, 1st resumed frame `98.4 ms`, `120/120` exact across 5/5 reps, 4P burst `1,793 tics/s` |

## Physical WAN Benchmarks (`data/wan/`, Public HyperDHT, 0 Open Inbound Ports)

| File | Deployment | Key Result |
| --- | --- | --- |
| `multiregion_3continent_doom.json` | 8-host 3-continent mesh (Mac `arm64` EU + GCP Frankfurt / South Carolina / Tokyo + Colab T4, `n = 1` per cell) | Intra-region EU/US/Asia `3.34 / 3.81 / 3.47 ms` (`0` misses); Mac+EU1 `21.79 ms` (`0` misses); Mac+US1 -> EU1 spare `119.8 -> 21.5 ms` (`60 -> 0` misses); `100%` exact SHA-256 on all completed runs |
| `wan_high_power_doom.json` | Mac High Power + Colab T4 (`n = 1`) | Cross-arch `arm64`/`x86_64` split and recovery over public HyperDHT |
| `wan_low_power_doom.json` | Mac Low Power + Colab T4 (`n = 1`) | Cross-arch `arm64`/`x86_64` split and recovery over public HyperDHT |

## Reproducing the Quorum Failover Benchmark

```bash
bash engine/build.sh
node scripts/bench-quorum-failover.mjs --reps 5 --output data/single-host/quorum-failover.json
```
