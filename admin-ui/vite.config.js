import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const reactPackages = ["react", "react-dom", "react-is", "react-hot-toast"];

export default defineConfig({
  root: path.resolve(process.cwd(), "admin-ui"),
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "root-react-dependencies",
      config({ root }) {
        // Dedupe resolves from Vite's root. Only the repository root is managed by npm ci.
        if (path.resolve(root) === process.cwd()) return;
        const alias = Object.fromEntries(reactPackages.map(name => [name, path.resolve("node_modules", name)]));
        return { resolve: { alias } };
      }
    }
  ],
  resolve: { dedupe: reactPackages },
  base: "/admin/",
  build: {
    outDir: path.resolve(process.cwd(), "public/admin-app"),
    emptyOutDir: true
  }
});
