import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ZipWriter,
  BlobWriter,
  BlobReader,
  configure,
} from "../vendor/zip-2.8.11.js";
import { VERSION } from "../js/core.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "index.html",
  "style.css",
  "sw.js",
  "manifest.webmanifest",
  ".nojekyll",
  ".gitignore",
  "package.json",
  "package-lock.json",
  "README.md",
  "TEST-RESULTS.md",
  "THIRD-PARTY-NOTICES.md",
  "SPEC.md",
  "PLAN.md",
  "AGENTS.md",
];
async function collect(directory) {
  for (const entry of await readdir(path.join(root, directory), {
    withFileTypes: true,
  })) {
    const relative = directory + "/" + entry.name;
    if (entry.isDirectory()) await collect(relative);
    else if (entry.isFile()) files.push(relative);
  }
}
for (const directory of ["js", "icons", "vendor", "tests", "tools"])
  await collect(directory);
configure({ useWebWorkers: false });
const writer = new ZipWriter(new BlobWriter());
for (const name of files.sort())
  await writer.add(
    name,
    new BlobReader(new Blob([await readFile(path.join(root, name))])),
  );
const archive = await writer.close();
const output = path.join(root, `manga-bookshelf-${VERSION}.zip`);
await writeFile(output, new Uint8Array(await archive.arrayBuffer()), {
  flag: "wx",
});
console.log(`Created ${output} (${archive.size} bytes, ${files.length} files)`);
