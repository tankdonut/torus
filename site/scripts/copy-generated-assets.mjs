import { copyFileSync, mkdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const siteRoot = fileURLToPath(new URL("../", import.meta.url));
const repoDocs = resolve(siteRoot, "..", "docs");
const outDir = resolve(siteRoot, "public", "docs");

mkdirSync(outDir, { recursive: true });
for (const name of ["bench/efficiency.html", "bench/bench-records.json"]) {
	copyFileSync(resolve(repoDocs, name), resolve(outDir, basename(name)));
	console.log(`site: copied docs/${name} -> site/public/docs/${basename(name)}`);
}
