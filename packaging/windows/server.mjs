// Zero-dependency static server for the packaged duckdiff build.
// Binds to loopback only, serves the bundled dist/ directory, and opens the
// default browser. This is a portable launcher, not an installer.

import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Packaged layout keeps dist/ beside server.mjs. A fresh clone can run the
// launcher directly from packaging/windows against the repo-root build.
let dist = path.join(here, "dist");
if (!existsSync(path.join(dist, "index.html"))) {
  const repoDist = path.resolve(here, "..", "..", "dist");
  if (existsSync(path.join(repoDist, "index.html"))) dist = repoDist;
}
const host = "127.0.0.1";
const port = Number(process.env.PORT ?? 4173);
const quiet = process.argv.includes("--no-open");

if (!existsSync(path.join(dist, "index.html"))) {
  console.error("dist/index.html is missing. Run npm run build before packaging.");
  process.exit(1);
}

const mime = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".map", "application/json; charset=utf-8"],
  [".woff2", "font/woff2"],
]);

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${host}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end("bad request");
    return;
  }
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let file = path.resolve(dist, relative);
  // Refuse anything that escapes the packaged dist directory.
  if (file !== dist && !file.startsWith(dist + path.sep)) {
    response.writeHead(403).end("forbidden");
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    // Single-page app fallback, but never for asset-looking paths.
    if (path.extname(relative)) {
      response.writeHead(404).end("not found");
      return;
    }
    file = path.join(dist, "index.html");
  }
  const type = mime.get(path.extname(file).toLowerCase()) ?? "application/octet-stream";
  response.writeHead(200, {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "cache-control": path.basename(file).startsWith("index.") ? "no-cache" : "public, max-age=86400",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(file).pipe(response);
});

server.on("error", (error) => {
  console.error(`could not start on ${host}:${port}: ${error.message}`);
  process.exit(1);
});

server.listen(port, host, () => {
  const url = `http://${host}:${port}/`;
  console.log(`duckdiff is running at ${url}`);
  console.log("Everything stays on this machine. Close this window or press Ctrl+C to stop.");
  if (!quiet) {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
  }
});
