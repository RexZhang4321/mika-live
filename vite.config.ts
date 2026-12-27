import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // .env holds your OpenAI key. The page never needs it, and Vite would restart each time it was saved.
  envDir: false,
  // Only what the page is made of can be fetched. Vite blocks .env by name too, but on Windows a file has more names than one.
  server: { fs: { allow: ["index.html", "src", "shared", "node_modules"] } },
  // Pre-bundled up front so the first visit doesn't reload halfway through.
  optimizeDeps: {
    include: ["react", "react-dom/client", "three", "three/addons/loaders/GLTFLoader.js", "@pixiv/three-vrm", "marked", "dompurify"],
  },
});
