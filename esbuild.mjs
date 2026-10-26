import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: [
    { in: 'src/extension.ts', out: 'extension' },
    { in: 'src/drivers/sandboxDriver.ts', out: 'drivers/sandboxDriver' },
    { in: 'src/sandbox/crx.ts', out: 'sandbox/crx' },
    { in: 'src/mcp/server.ts', out: 'mcp/mcpServer' },
    { in: 'src/test/protocol.test.ts', out: 'test/protocol.test' },
    { in: 'src/test/bridge.test.ts', out: 'test/bridge.test' },
    { in: 'src/test/guardrails.test.ts', out: 'test/guardrails.test' },
    { in: 'src/test/rateLimiter.test.ts', out: 'test/rateLimiter.test' },
    { in: 'src/test/validator.test.ts', out: 'test/validator.test' },
    { in: 'src/test/mcpSmoke.test.ts', out: 'test/mcpSmoke.test' },
    { in: 'src/test/executor.test.ts', out: 'test/executor.test' },
  ],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outdir: 'dist',
  // playwright-core MUST stay external: it makes runtime path assumptions
  // relative to its own file location (__dirname/package.json) and breaks
  // when bundled into an arbitrary directory. It ships as a real runtime
  // dependency (package.json "dependencies") inside the VSIX instead.
  external: ['vscode', 'playwright-core'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  tsconfig: 'tsconfig.json',
  outbase: 'src',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('[watch] build started');
} else {
  await esbuild.build(options);
}
