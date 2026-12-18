import { readFileSync } from "node:fs";
import { loadApiProvider } from "promptfoo";

export default class OpenRouterJudge {
  constructor({ config }) {
    this.config = config;
  }

  id() {
    return this.config.model;
  }

  async callApi(...args) {
    const key = readFileSync("/dev/shm/skillcheck-judge/key", "utf8");

    if (!key) {
      throw new Error("missing OpenRouter judge key");
    }

    const provider = await loadApiProvider(this.id(), {
      options: { config: { passthrough: this.config.passthrough } },
      env: { OPENROUTER_API_KEY: key },
    });

    return provider.callApi(...args);
  }
}
