# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/danielhutapea36/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/danielhutapea36/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280x720 RGBA screenshots into the
smallest PNG it can find, written from scratch for make.fun's "Squeeze
screenshots into the smallest PNG, 27 November 2026" bounty. It answers all
8 instances of a set in one run, inside the 60-second wall.

## The idea

The input is a stored PNG — colour type 6, every row unfiltered, about
3.7 MB — so almost all of the size is structure the encoder can remove:

- **Form reduction.** A palette (colour type 3, at most 256 colours, its
  transparent entries first so tRNS stays short) when the image holds few
  colours; grey (type 0) or grey+alpha (type 4) when every pixel is grey;
  RGB (type 2) when every pixel is opaque; and a tRNS key (type 0 or 2)
  when every non-opaque pixel is one exact transparent value and no opaque
  pixel shares it. Two palette orders are tried (by count, by luminance),
  because neighbouring indices with close luminance filter to smaller
  deltas.
- **Per-row filter choice.** For every row all five PNG filters are built
  once and the row keeps the best by one of four rules: a fixed filter for
  the whole image, the minimum-sum heuristic (PNG spec 12.8), the fewest
  distinct neighbouring byte pairs, or brute force (each trial row
  compressed by zlib at level 4 after the 32 KiB written before it, the
  smallest kept). The five trials are shared across the rules, so a row is
  filtered five times no matter how many rules run.
- **Screening, then the strongest DEFLATE.** Every form x filter choice is
  weighed by one zlib run at level 6 plus its PLTE/tRNS chunk bytes, the
  smallest wins; the winner is then re-compressed at levels 6 and 9 with
  the default and filtered strategies, the smallest stream kept. (Measured
  on the practice set: level 9 is not always smaller than level 6 for the
  same filtered data, and memLevel 9 is worse than memLevel 8, so every
  level is tried.)

Only Node's built-ins are used; the DEFLATE work is zlib's, the PNG logic
is this repository's own. The program is deterministic: no clock, no
randomness, no environment but the input bytes, so two runs write the
same bytes.

## Layout

- `main.ts` — the entrypoint: reads each `/input/<id>/image.png`,
  writes `/output/<id>/image.png`.
- `encode.mjs` — the decoder, the form/filter screening and the encoder.

## Local check

From inside the unpacked kit:

```sh
node cli/makefun.mjs check --kit . --repo <this repo> --worktree
makefun grade-local --kit . --bot <this repo> --driver process
```

## License

MIT — see `LICENSE`.
