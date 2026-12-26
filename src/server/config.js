const path = require("node:path");

function parseServerConfig(env, userDataDir) {
  const enabled = env.STREAMBERT_SERVER === "1";
  const password = enabled ? env.STREAMBERT_PASSWORD || "" : "";
  if (enabled && !password.trim()) {
    throw new Error("STREAMBERT_PASSWORD must be set in server mode");
  }

  const port = enabled ? Number(env.STREAMBERT_PORT) : NaN;
  const httpPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8080;
  let httpsPort = 0;
  const httpsRaw = enabled ? (env.STREAMBERT_HTTPS_PORT || "").trim() : "";
  if (httpsRaw) {
    const value = Number(httpsRaw);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error("STREAMBERT_HTTPS_PORT must be a port number between 1 and 65535");
    }
    if (value === httpPort) throw new Error("STREAMBERT_HTTPS_PORT must differ from the HTTP port");
    httpsPort = value;
  }
  const tlsCert = enabled ? (env.STREAMBERT_TLS_CERT || "").trim() : "";
  const tlsKey = enabled ? (env.STREAMBERT_TLS_KEY || "").trim() : "";
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error("Set both STREAMBERT_TLS_CERT and STREAMBERT_TLS_KEY, or leave both unset for a self-signed certificate");
  }
  const maxPages = enabled ? Number(env.STREAMBERT_MAX_HIDDEN_PAGES?.trim() || NaN) : NaN;
  return {
    enabled,
    resetMainPin: enabled && env.STREAMBERT_RESET_MAIN_PIN === "1",
    password,
    port: httpPort,
    httpsPort,
    tlsCert: tlsCert ? path.resolve(tlsCert) : "",
    tlsKey: tlsKey ? path.resolve(tlsKey) : "",
    tlsHosts: enabled
      ? (env.STREAMBERT_TLS_HOSTS || "").split(",").map((entry) => entry.trim()).filter(Boolean)
      : [],
    host: (enabled && env.STREAMBERT_HOST?.trim()) || "0.0.0.0",
    maxHiddenPages: Number.isSafeInteger(maxPages) ? Math.max(1, maxPages) : 2,
    downloadDir: enabled && env.STREAMBERT_DOWNLOAD_DIR
      ? path.resolve(env.STREAMBERT_DOWNLOAD_DIR)
      : path.join(userDataDir, "Downloads"),
    allowedDirs: enabled
      ? (env.STREAMBERT_ALLOWED_DIRS || "").split(",").map((entry) => entry.trim()).filter(Boolean)
          .map((entry) => path.resolve(entry))
      : [],
  };
}

module.exports = { parseServerConfig };
