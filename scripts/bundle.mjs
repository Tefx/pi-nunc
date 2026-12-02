import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleBanner, bundleExtension, logicalPath } from "../dist/build/bundle.js";

const source = fileURLToPath(new URL("../dist/src/", import.meta.url));
const entry = join(source, "index.js");
const original = readFileSync(entry, "utf8");
if (!original.startsWith(bundleBanner + "\n")) {
  const outputs = new Map(readdirSync(source, { recursive: true })
    .filter(file => file.endsWith(".js"))
    .map(file => [logicalPath(file), readFileSync(join(source, file), "utf8")]));
  writeFileSync(entry, bundleExtension(outputs));
}
rmSync(join(source, "index.js.map"), { force: true });
