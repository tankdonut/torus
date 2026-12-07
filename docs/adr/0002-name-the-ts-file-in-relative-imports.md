# Name the .ts file in relative imports

Relative imports under `extensions/` spell the `.ts` file directly, and TypeScript runs type-stripped with no build step. The engine's resolver treats a `.js` specifier as extensionless when only TypeScript exists and probes a list of candidates first. With every entry re-resolving a shared graph, that spelling was the bulk of torus's startup cost, so the odd-looking spelling is deliberate.

## Considered Options

- **`.ts` specifiers with `allowImportingTsExtensions`** (chosen): the resolver finds each file on the first probe, and `tsconfig.json` stays `noEmit`, which is what permits the option.
- **`.js` specifiers, the TypeScript convention**: rejected for the resolver cost above.
- **A build step emitting `.js`**: rejected because a second copy of every module would drift.

## Consequences

`tests/import-specifiers.test.mjs` enforces the spelling and `npm run bench:startup` measures it. The resolver is the engine's jiti: for a `.js` specifier it stats candidates such as `x.js.js` and `x.js/index.ctsx` before falling back to the `.ts` file.
