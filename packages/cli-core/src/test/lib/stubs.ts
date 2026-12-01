/**
 * What closed the last frame in captured UI output: the text after its `└`
 * ("Done", "Next steps", "Paused"), or `undefined` when the frame was left
 * open.
 */
export function frameClose(out: string): string | undefined {
  return Array.from(Bun.stripANSI(out).matchAll(/^└ {2}(.*)$/gm)).at(-1)?.[1];
}
