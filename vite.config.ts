import vue from "@vitejs/plugin-vue"
import { fileURLToPath, URL } from "node:url"
import icons from "unplugin-icons/vite"
import { defineConfig, type Plugin } from "vite"
import { sentryVitePlugin } from "@sentry/vite-plugin"

/**
 * Keeps source maps out of anything served to a visitor.
 *
 * Vite's dev server always generates (inline) source maps for transformed
 * modules and exposes them on `.map` URLs. Returning an empty map from a post
 * transform hook prevents inline `sourceMappingURL=data:...` comments, and a
 * middleware answers every `.map` request with 404 on both the dev and the
 * preview server.
 */
function hideSourceMapsFromVisitors(): Plugin {
  return {
    name: "hide-source-maps-from-visitors",
    apply: "serve",
    transform(code) {
      if (this.environment.config.command === "build") {
        return null
      }
      // An empty mapping suppresses Vite's inline source map comment without
      // changing the served code.
      return { code, map: { mappings: "" } }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0].endsWith(".map")) {
          res.statusCode = 404
          res.end()
          return
        }
        next()
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0].endsWith(".map")) {
          res.statusCode = 404
          res.end()
          return
        }
        next()
      })
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ command }) => {
  // The Sentry plugin only makes sense for a production build. In serve mode
  // (`vite` dev server and `vite preview`) it must not even be instantiated so
  // that no Sentry endpoint can be contacted while previewing.
  const includeSentryPlugin = command === "build"

  return {
    base: "/",
    build: {
      // Build real source maps for Sentry. The Sentry plugin switches them to
      // hidden maps and removes them from the output directory, so neither the
      // map files nor any `sourceMappingURL` comment reach `dist`.
      sourcemap: true,
    },
    dev: {
      // Do not emit CSS source maps in dev. JS source maps are additionally
      // neutralized by `hideSourceMapsFromVisitors` below.
      sourcemap: { js: false, css: false },
    },
    plugins: [
      vue(),
      icons({
        scale: 1.3333, // ~24px at the current default font size of 18px
        compiler: "vue3",
      }),
      hideSourceMapsFromVisitors(),
      ...(includeSentryPlugin
        ? sentryVitePlugin({
            org: "digitalservice",
            project: "ris-cm",
            authToken: process.env.SENTRY_AUTH_TOKEN,
            // Allows pointing uploads at a local stand-in via SENTRY_URL.
            url: process.env.SENTRY_URL,
            telemetry: false,
            sourcemaps: {
              // Remove every source map (including the ones enabled above)
              // from the build output and switch visible maps to hidden ones,
              // independently of whether an upload actually runs. This also
              // applies without an auth token, so an unconfigured build never
              // ships maps or mapping references.
              delete: true,
            },
          })
        : []),
    ],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
    },
  }
})
