import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(root, ".gas-build");
const gasDir = path.join(root, "gas");

const findOutput = async (extension) => {
  const files = await fs.readdir(outputDir);
  const match = files.find((name) => name.endsWith(extension));
  if (!match) throw new Error(`Vite did not emit ${extension} output.`);
  return fs.readFile(path.join(outputDir, match), "utf8");
};

try {
  await build({
    root,
    configFile: false,
    mode: "production",
    envDir: root,
    publicDir: false,
    logLevel: "warn",
    // HTML Service's script sanitizer interprets // inside template literals
    // as a line comment. Emit quoted strings/concatenation for the GAS bundle.
    esbuild: { supported: { "template-literal": false } },
    build: {
      outDir: outputDir,
      emptyOutDir: true,
      cssCodeSplit: false,
      minify: "esbuild",
      sourcemap: false,
      lib: {
        entry: path.join(root, "src", "main.js"),
        name: "ZaplayVideoApp",
        formats: ["iife"],
        fileName: () => "app.js",
      },
    },
  });

  const [sourceHtml, javascript, stylesheet] = await Promise.all([
    fs.readFile(path.join(root, "index.html"), "utf8"),
    findOutput(".js"),
    findOutput(".css"),
  ]);

  const safeJavascript = javascript.replace(/<\/script/gi, "<\\/script");
  const safeStylesheet = stylesheet.replace(/<\/style/gi, "<\\/style");
  const html = sourceHtml
    .replace(/<head>/i, '<head>\n    <base target="_top" />')
    .replace(/<\/head>/i, () => `    <style>${safeStylesheet}</style>\n  </head>`)
    .replace(/\s*<script\s+type=["']module["']\s+src=["']\/src\/main\.js["']><\/script>/i, () => `\n    <script>${safeJavascript}</script>`);

  if (/\/(?:src|assets)\//.test(html) || /<script[^>]+type=["']module["']/i.test(html)) {
    throw new Error("GAS HTML still contains local module or asset references.");
  }

  await fs.mkdir(gasDir, { recursive: true });
  await fs.writeFile(path.join(gasDir, "Index.html"), html, "utf8");
  console.log(`Built GAS frontend: ${path.join(gasDir, "Index.html")}`);
} finally {
  await fs.rm(outputDir, { recursive: true, force: true });
}
