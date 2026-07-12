#!/usr/bin/env node
/**
 * Entry shim: silence the node:sqlite ExperimentalWarning before the module
 * graph loads it (static imports would evaluate first), then run the app.
 */
const origEmitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
  const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
  const name = type ?? (warning as { name?: string } | undefined)?.name;
  if (name === 'ExperimentalWarning') return;
  origEmitWarning(warning, ...rest);
}) as typeof process.emitWarning;

const { main } = await import('./app.js');
main().catch((err: unknown) => {
  console.error(`uni: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
