[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Itachidor1/png-squeeze-1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Itachidor1/png-squeeze-1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — Lossless Screenshot Optimizer

Entry 1 for the [make.fun "Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127). A single `main.ts` (Node 22, standard library only) that rewrites each 1280×720 screenshot as the smallest lossless PNG it can, in under 60 seconds for a set of 8.

## How it works

- **Colour-type reduction, per theme**: flat screenshots (≤256 colours) become palette PNGs (1 byte/px), grey screenshots become greyscale (colour type 0), rich screenshots drop the opaque alpha channel to RGB, alpha screenshots stay RGBA.
- **Per-row filter search**: every row tries all five PNG filters and keeps the one that compresses best.
- **Custom optimal-parsing deflate**: a lazy-matching LZ77 pass feeds a forward dynamic-programming optimal parse with exact bit costs, choosing per block between dynamic and fixed Huffman — verified by round-trip inflate, and kept only when it beats zlib level 9 (it wins by 1.4–6.1% per image).

## Practice score

**724,166 / 1,000,000** on the kit's practice set (8/8 answered, deterministic — two runs byte-identical), vs the house baseline fixed-paeth at 420,399 and the scale point at 666,667. Per instance: i001 718, i002 731, i003 715, i004 726, i005 750, i006 716, i007 705, i008 732.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=../kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`), writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`). Deterministic: two runs write identical bytes. No dependencies, no network.
