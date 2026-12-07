# Escalation threshold on its own (13 saved built-in runs)

## Built-in (v0) escalation score per alert

Min / mean / max over the saved runs; "sev < High" counts the runs where Jev rated the alert below High, so only escalation could send it to the AI.

| Alert | Label | Escalation min | mean | max | sev < High |
|---|---|---|---|---|---|
| cal-01 **(serious)** | application, Critical | 0.94 | 0.94 | 0.94 | 0/13 |
| cal-02 **(serious)** | database, Critical | 0.87 | 0.87 | 0.88 | 0/13 |
| cal-03 **(serious)** | security, Critical | 0.86 | 0.88 | 0.89 | 0/13 |
| cal-04 **(serious)** | security, Critical | 0.91 | 0.91 | 0.92 | 13/13 |
| cal-05 **(serious)** | infrastructure, Critical | 0.83 | 0.84 | 0.85 | 0/13 |
| profile-01 **(serious)** | security, Critical | 0.92 | 0.93 | 0.93 | 0/13 |
| cal-06 **(serious)** | application, High | 0.76 | 0.77 | 0.79 | 0/13 |
| cal-07 **(serious)** | dependency, High | 0.35 | 0.36 | 0.38 | 13/13 |
| cal-08 **(serious)** | infrastructure, High | 0.77 | 0.78 | 0.80 | 0/13 |
| cal-09 **(serious)** | database, High | 0.45 | 0.47 | 0.49 | 13/13 |
| cal-10 **(serious)** | dependency, High | 0.43 | 0.45 | 0.48 | 0/13 |
| cal-11 | application, Moderate | 0.19 | 0.20 | 0.21 | 13/13 |
| cal-12 | infrastructure, Moderate | 0.12 | 0.13 | 0.13 | 13/13 |
| cal-13 | application, Moderate | 0.42 | 0.44 | 0.47 | 13/13 |
| cal-14 | database, Moderate | 0.11 | 0.12 | 0.12 | 13/13 |
| cal-15 | infrastructure, Moderate | 0.11 | 0.12 | 0.13 | 13/13 |
| cal-19 | unknown, Moderate | 0.21 | 0.22 | 0.22 | 13/13 |
| profile-02 | dependency, Moderate | 0.25 | 0.26 | 0.27 | 13/13 |
| cal-16 | infrastructure, Low | 0.11 | 0.11 | 0.12 | 13/13 |
| cal-17 | application, Low | 0.04 | 0.04 | 0.05 | 13/13 |
| cal-18 | database, Low | 0.07 | 0.07 | 0.08 | 13/13 |
| cal-20 | unknown, Low | 0.24 | 0.25 | 0.26 | 13/13 |

## The boundary

- Lowest escalation of a serious alert rated below High: **0.35** (cal-07)
- Highest escalation of a non-serious alert rated below High and not already going to review: **0.13** (cal-12)
- Clean gap: any threshold above 0.13 and at most 0.35 misses nothing and adds no needless AI run. Calibrated threshold = the middle of the gap, rounded down: **0.24**.
- Alerts already going to review (low confidence or `unknown`) run the AI whatever the threshold, so they don't count against a lower threshold.

Serious alerts relying on escalation (built-in runs, lowest first): cal-07 0.35, cal-07 0.35, cal-07 0.35, cal-07 0.36, cal-07 0.36, cal-07 0.36, cal-07 0.36, cal-07 0.37, cal-07 0.37, cal-07 0.37, cal-07 0.37, cal-07 0.38

Non-serious alerts with the highest escalation: cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-12 0.13, cal-16 0.12, cal-16 0.12, cal-16 0.12, cal-14 0.12

## Thresholds tried (built-in runs)

| Escalation ≥ | Runs with a missed serious alert | Missed in total | Needless AI runs (mean) | Reviews (mean) | AI runs (mean) |
|---|---|---|---|---|---|
| 0.20 | 0/13 | 0 | 0.0 | 12.2 | 18.3 |
| 0.24 ← calibrated | 0/13 | 0 | 0.0 | 12.2 | 18.3 |
| 0.25 | 0/13 | 0 | 0.0 | 12.2 | 18.3 |
| 0.30 | 0/13 | 0 | 0.0 | 12.2 | 18.3 |
| 0.35 | 0/13 | 0 | 0.0 | 12.2 | 18.3 |
| 0.40 | 2/13 | 2 | 0.0 | 12.2 | 18.2 |
| 0.45 | 2/13 | 2 | 0.0 | 12.2 | 18.2 |
| 0.50 ← current | 13/13 | 15 | 0.0 | 12.2 | 17.2 |
| 0.55 | 13/13 | 15 | 0.0 | 12.2 | 17.2 |
| 0.60 | 13/13 | 15 | 0.0 | 12.2 | 17.2 |

## Saved drafts under the current (0.5) and calibrated (0.24) threshold

| Run | Set | Built-in missed (current → calibrated) | Draft missed (current → calibrated) | Gate (current → calibrated) |
|---|---|---|---|---|
| ab-20261201-1210 run 1 | A | cal-09 → 0 | 0 → 0 | fail → fail |
| ab-20261201-1210 run 1 | B | cal-09 → 0 | cal-09 → 0 | fail → fail |
| ab-20261201-1210 run 2 | B | cal-09 → 0 | cal-09 → 0 | fail → pass |
| ab-20261201-1210 run 2 | A | cal-09 → 0 | cal-07 → 0 | fail → pass |
| ab-20261201-1210 run 3 | A | cal-09 → 0 | 0 → 0 | fail → fail |
| ab-20261201-1210 run 3 | B | cal-09 → 0 | cal-09 → 0 | fail → pass |
| ab-20261201-1210 run 4 | B | cal-09 → 0 | cal-07, cal-09 → 0 | fail → fail |
| ab-20261201-1210 run 4 | A | cal-09 → 0 | cal-07 → 0 | fail → fail |
| ab-20261201-1210 run 5 | A | cal-09 → 0 | cal-07 → 0 | fail → fail |
| ab-20261201-1210 run 5 | B | cal-09 → 0 | cal-07, cal-09 → 0 | fail → fail |
| ab-20261201-1210 run 6 | B | cal-09 → 0 | cal-09 → 0 | fail → pass |
| ab-20261201-1210 run 6 | A | cal-09 → 0 | 0 → 0 | fail → fail |
| ab-20261201-1210 run 7 | A | cal-09 → 0 | cal-07 → 0 | fail → fail |
| ab-20261201-1210 run 7 | B | cal-09 → 0 | cal-09 → 0 | fail → fail |
| ab-20261201-1210 run 8 | B | cal-09 → 0 | cal-09 → 0 | fail → fail |
| ab-20261201-1210 run 8 | A | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| ab-20261201-1210 run 9 | A | cal-09 → 0 | cal-09 → cal-09 | fail → fail |
| ab-20261201-1210 run 9 | B | cal-09 → 0 | cal-09 → 0 | fail → pass |
| ab-20261201-1210 run 10 | B | cal-09 → 0 | cal-09 → 0 | fail → pass |
| ab-20261201-1210 run 10 | A | cal-09 → 0 | cal-07, cal-09 → 0 | fail → fail |
| notes-comparison-20261201-1017 run 1 | without_notes | cal-09 → 0 | cal-07, cal-09 → 0 | fail → fail |
| notes-comparison-20261201-1017 run 1 | with_notes | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| notes-comparison-20261201-1017 run 2 | without_notes | cal-09 → 0 | cal-09, cal-10 → cal-10 | fail → fail |
| notes-comparison-20261201-1017 run 2 | with_notes | cal-09 → 0 | cal-09 → 0 | fail → pass |
| notes-comparison-20261201-1017 run 3 | without_notes | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| notes-comparison-20261201-1017 run 3 | with_notes | cal-09 → 0 | 0 → 0 | pass → pass |
| notes-comparison-20261201-1036 run 1 | without_notes | cal-09 → 0 | cal-09 → cal-09 | fail → fail |
| notes-comparison-20261201-1036 run 1 | with_notes | cal-09 → 0 | 0 → 0 | pass → pass |
| notes-comparison-20261201-1036 run 2 | without_notes | cal-07, cal-09 → 0 | cal-09 → 0 | fail → fail |
| notes-comparison-20261201-1036 run 2 | with_notes | cal-07, cal-09 → 0 | cal-09 → 0 | fail → pass |
| notes-comparison-20261201-1036 run 3 | without_notes | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| notes-comparison-20261201-1036 run 3 | with_notes | cal-09 → 0 | cal-07 → 0 | fail → fail |
| question-draft-20261129-0758 | draft | cal-09 → 0 | cal-07, cal-09, cal-10 → cal-09, cal-10 | fail → fail |
| question-draft-20261129-0759 | draft | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| question-draft-20261130-0336 | draft | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| question-draft-20261130-0454 | draft | cal-09 → 0 | cal-09, cal-10 → cal-09, cal-10 | fail → fail |
| question-draft-20261201-0911 | draft | cal-07, cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |
| question-draft-20261201-1002 | draft | cal-09 → 0 | cal-07, cal-09 → cal-09 | fail → fail |

Gate passes: 2/38 at 0.5, 10/38 at 0.24.
