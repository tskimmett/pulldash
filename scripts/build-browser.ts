import tailwind from "bun-plugin-tailwind";
import { createHash } from "crypto";
import { watch } from "fs";
import { cp, readdir, rm } from "fs/promises";
import { resolve } from "path";
import { EXTENSION_ZIP } from "../src/browser/lib/changelog";
import { createZip } from "./zip";

const isWatch = process.argv.includes("--watch");
// Bun's browser default includes React's development profiler. Its User
// Timing entries can accumulate on every render, including idle refreshes.
const define = {
  "process.env.NODE_ENV": JSON.stringify(
    isWatch ? "development" : "production"
  ),
};

/**
 * Copy the Static Web App config, allowing the inline <script>s of the built
 * index.html by hash so the CSP's script-src needs no 'unsafe-inline'.
 */
async function writeStaticWebAppConfig(indexHtml: string) {
  const config = await Bun.file(
    "./src/browser/staticwebapp.config.json"
  ).json();
  const hashes = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) =>
      `'sha256-${createHash("sha256").update(body!).digest("base64")}'`
  );
  const headers = config.globalHeaders as Record<string, string>;
  headers["Content-Security-Policy"] = headers[
    "Content-Security-Policy"
  ]!.replace("script-src 'self'", ["script-src 'self'", ...hashes].join(" "));
  await Bun.write(
    "./dist/browser/staticwebapp.config.json",
    JSON.stringify(config, null, 2)
  );
}

/**
 * Package the single-tab browser extension so people can download it from
 * the site and load it unpacked (see the "What's new" entry).
 */
async function writeExtensionZip() {
  const dir = "./extension/single-tab";
  const names = (await readdir(dir)).sort();
  const entries = await Promise.all(
    names.map(async (name) => ({
      name: `better-pr-single-tab/${name}`,
      data: await Bun.file(`${dir}/${name}`).bytes(),
    }))
  );
  await Bun.write(`./dist/browser/${EXTENSION_ZIP}`, createZip(entries));
}

async function build() {
  const start = performance.now();
  // With code splitting, chunk hash assignments reshuffle between builds;
  // stale chunks from a previous build can shadow current ones. Always
  // start from a clean output directory.
  await rm("./dist/browser", { recursive: true, force: true });

  // Build main app
  const mainResult = await Bun.build({
    define,
    entrypoints: ["./src/browser/index.html"],
    outdir: "./dist/browser",
    plugins: [tailwind],
    target: "browser",
    format: "esm",
    // Keep dynamic imports (e.g. mermaid for semantic review diagrams) out
    // of the main bundle.
    splitting: true,
  });

  if (!mainResult.success) {
    console.error("Main build failed:");
    for (const log of mainResult.logs) {
      console.error(log);
    }
    return false;
  }

  // Make paths absolute to root in index.html
  const indexPath = "./dist/browser/index.html";
  let indexHtml = (await Bun.file(indexPath).text()).replaceAll("./", "/");

  // Bun bug: with splitting enabled, the generated index.html can point its
  // <script> at an arbitrary chunk instead of the entry point. Rewrite the
  // src from the build manifest, which reports the entry point correctly.
  const entryJs = mainResult.outputs.find(
    (o) => o.kind === "entry-point" && o.path.endsWith(".js")
  );
  if (entryJs) {
    // Split on both separators and match any src (Windows emits absolute
    // paths like "D:/repo/dist/browser/chunk.js" or with backslashes).
    const entryName = entryJs.path.split(/[\\/]/).pop()!;
    indexHtml = indexHtml.replace(
      /(<script\b[^>]*\bsrc=")[^"]+\.js(")/,
      `$1/${entryName}$2`
    );
  }
  await Bun.write(indexPath, indexHtml);

  await cp(
    resolve(process.cwd(), "src", "browser", "logo.svg"),
    resolve(process.cwd(), "dist", "browser", "logo.svg")
  );
  // PWA icons are referenced by absolute path from the manifest, which Bun
  // copies without rewriting.
  await cp(
    resolve(process.cwd(), "src", "browser", "icons"),
    resolve(process.cwd(), "dist", "browser", "icons"),
    { recursive: true }
  );
  // Azure Static Web Apps routing (SPA fallback, cache and security
  // headers). The local server also serves these headers.
  await writeStaticWebAppConfig(indexHtml);
  await writeExtensionZip();

  // Build worker separately with document shim for Prism/refractor
  const workerResult = await Bun.build({
    define,
    entrypoints: ["./src/browser/lib/diff-worker.ts"],
    outdir: "./dist/browser/lib",
    target: "browser",
    format: "esm",
    banner: `// Worker shim for libraries that check for document (Prism/refractor)
if (typeof document === 'undefined') {
  globalThis.document = {
    currentScript: null,
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    createElement: () => ({
      setAttribute: () => {},
      getAttribute: () => null,
      appendChild: () => {},
      removeChild: () => {},
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      style: {},
      innerHTML: '',
      textContent: '',
    }),
    createTextNode: () => ({ textContent: '' }),
    createDocumentFragment: () => ({ appendChild: () => {}, childNodes: [] }),
    head: { appendChild: () => {}, removeChild: () => {} },
    body: { appendChild: () => {}, removeChild: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
`,
  });

  if (!workerResult.success) {
    console.error("Worker build failed:");
    for (const log of workerResult.logs) {
      console.error(log);
    }
    return false;
  }

  const allOutputs = [...mainResult.outputs, ...workerResult.outputs];

  if (isWatch) {
    // Keep watch output to one line so the dev server URL stays on screen.
    console.log(
      `Bundled ${allOutputs.length} files in ${Math.round(performance.now() - start)}ms → ${devUrl}`
    );
    return true;
  }

  console.log(`Bundled ${allOutputs.length} files`);
  for (const output of allOutputs) {
    console.log(`  ${output.path}`);
  }
  return true;
}

// Matches the port src/node/main.ts listens on.
const devUrl = `http://localhost:${Number(process.env.PORT) || 3002}`;

await build();

if (isWatch) {
  const srcDir = resolve(import.meta.dir, "..", "src", "browser");

  let debounce: Timer | null = null;
  watch(srcDir, { recursive: true }, (_event, filename) => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(async () => {
      process.stdout.write(`${filename} changed. `);
      await build();
    }, 100);
  });
}
