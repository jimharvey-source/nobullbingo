// Serves the site and /api/signup the way Vercel does. Used by test_site.js.
const http = require("http"), fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
const signup = require("../api/signup.js");

module.exports = () => new Promise(done => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/signup") {
      let raw = "";
      req.on("data", d => raw += d).on("end", () => {
        // Vercel reads a JSON body on first use, and throws if it is broken.
        Object.defineProperty(req, "body", { get: () => raw ? JSON.parse(raw) : undefined });
        res.status = c => { res.statusCode = c; return res; };
        res.json = o => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); return res; };
        signup(req, res);
      });
      return;
    }
    const file = path.join(ROOT, url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
    if (!file.startsWith(ROOT) || !TYPES[path.extname(file)] || !fs.existsSync(file)) { res.statusCode = 404; return res.end("Not found"); }
    res.setHeader("Content-Type", TYPES[path.extname(file)]);
    res.end(fs.readFileSync(file));
  });
  server.listen(0, "127.0.0.1", () => done({ url: "http://127.0.0.1:" + server.address().port, close: () => server.close() }));
});
