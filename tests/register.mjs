// Lets node --test import what Vite would: extensionless specifiers
// ("./storage"), .jsx (compiled as the web build), CSS and plain JSON imports.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (err?.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".")) throw err;
      try {
        return next(specifier + ".js", context);
      } catch {
        return next(specifier + ".jsx", context);
      }
    }
  },
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    // The app's own JSON imports (locales); dependencies load theirs as usual
    if (url.endsWith(".json") && !url.includes("/node_modules/") && context.importAttributes?.type !== "json") {
      const json = readFileSync(fileURLToPath(url), "utf8");
      return { format: "module", source: `export default ${json};`, shortCircuit: true };
    }
    if (url.endsWith(".jsx")) {
      const { code } = transformSync(readFileSync(fileURLToPath(url), "utf8"), {
        loader: "jsx", jsx: "automatic", format: "esm", sourcefile: fileURLToPath(url), sourcemap: "inline",
        define: { "import.meta.env.MODE": '"web"' },
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    return next(url, context);
  },
});
