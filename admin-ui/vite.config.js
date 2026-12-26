import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const reactPackages = ["react", "react-dom", "react-is", "react-hot-toast"];
const rootImporter = path.resolve(process.cwd(), "package.json");

export default defineConfig({
  root: path.resolve(process.cwd(), "admin-ui"),
  plugins: [
    react(),
    tailwindcss(),
    {
      // Only the repository root is managed by npm ci. Resolve these packages as bare imports
      // from it so stale nested installs cannot take precedence and package exports still apply.
      // Directory aliases would bypass exports and load CommonJS builds through `main`.
      name: "root-react-dependencies",
      enforce: "pre",
      resolveId(source, importer, options) {
        if (!reactPackages.some(name => source === name || source.startsWith(`${name}/`))) return null;
        return this.resolve(source, rootImporter, { ...options, skipSelf: true });
      }
    }
  ],
  base: "/admin/",
  build: {
    outDir: path.resolve(process.cwd(), "public/admin-app"),
    emptyOutDir: true
  }
});
