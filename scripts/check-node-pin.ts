import { readFileSync } from "node:fs";

const pin = readFileSync(".node-version", "utf8").trim();
const dockerfile = readFileSync("container/Dockerfile", "utf8");

if (!/^FROM node:\$\{NODE_VERSION\}-/mu.test(dockerfile)) {
  console.error(
    "container/Dockerfile must use FROM node:${NODE_VERSION}-... and take NODE_VERSION from .node-version",
  );
  process.exitCode = 1;
}

if (!pin) {
  console.error(".node-version must pin a Node version");
  process.exitCode = 1;
}
