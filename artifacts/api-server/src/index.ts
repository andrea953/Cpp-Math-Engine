import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import app from "./app";
import { logger } from "./lib/logger";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot(): string {
  let dir = HERE;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "artifacts", "cpp-calculator", "index.html"))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return process.cwd();
}

const repoRoot = resolveRepoRoot();
const clientDir = path.join(repoRoot, "artifacts", "cpp-calculator");
const clientDistDir = path.join(clientDir, "dist", "public");

const port = 3000;

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    process.env.BASE_PATH = process.env.BASE_PATH || "/";
    const viteMiddlewarePromise = import("vite").then(({ createServer }) =>
      createServer({
        configFile: path.join(clientDir, "vite.config.ts"),
        server: {
          middlewareMode: true,
          hmr: false,
          ws: false,
        },
        appType: "spa",
      }).then((vite) => vite.middlewares),
    );

    app.use((req, res, next) => {
      viteMiddlewarePromise
        .then((middlewares) => middlewares(req, res, next))
        .catch(next);
    });
  } else if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.use((req, res, next) => {
      if (req.method === "GET" && !req.path.startsWith("/api")) {
        res.sendFile(path.join(clientDistDir, "index.html"));
        return;
      }
      next();
    });
  }

  app.listen(port, "0.0.0.0", (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }

    logger.info({ port }, `Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  logger.error({ err }, "Failed to start server");
  process.exit(1);
});
