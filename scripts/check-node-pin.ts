import { readFileSync } from "node:fs";

const pin = readFileSync(".node-version", "utf8").trim();
const tag = /^FROM node:([0-9.]+)-/mu.exec(readFileSync("container/Dockerfile", "utf8"))?.[1];

if (tag !== pin) {
  console.error(
    `container/Dockerfile uses node:${tag ?? "<missing>"}, but .node-version pins ${pin}`,
  );
  process.exitCode = 1;
}
