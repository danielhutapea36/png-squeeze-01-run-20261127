// png-squeeze-01-run-20261127: the entrypoint the grader runs (Node 22).
// One run answers every instance of a set: each /input/<id>/image.png is
// re-encoded losslessly by encode.mjs and written to /output/<id>/image.png.
// Deterministic: the same input bytes always produce the same output bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng } from './encode.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const output = await encodePng(input);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), output);
}
