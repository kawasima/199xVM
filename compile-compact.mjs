#!/usr/bin/env node
// compile-compact.mjs <source.java> <output-dir>
// Compiles a compact source file (no class declaration) using 199xVM's web compiler,
// against the JDK shim bundle.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { compileToClassFiles, parseJarMeta, buildMethodRegistry, buildClassInfo, setMethodRegistry, setKnownClassOwners, setClassInfo } from "./web/javac.js";

const [src, outDir] = process.argv.slice(2);
if (!src || !outDir) {
  console.error("Usage: compile-compact.mjs <source.java> <output-dir>");
  process.exit(1);
}

const shim = await parseJarMeta(new Uint8Array(readFileSync("jdk-shim/bundle.bin")));
setKnownClassOwners(shim.map(c => c.name));
setMethodRegistry(buildMethodRegistry(shim));
setClassInfo(buildClassInfo(shim));

for (const { name, bytes } of compileToClassFiles(readFileSync(src, "utf8"), basename(src, ".java"))) {
  writeFileSync(join(outDir, name.replace(/\//g, "$") + ".class"), bytes);
  console.log(`Compiled compact source ${src} → ${name}`);
}
