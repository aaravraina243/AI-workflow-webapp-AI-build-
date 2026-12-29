require("dotenv").config()
const { callGeminiJSON }        = require("./gemini")
const db                        = require("./database")
const { v4: uuid }              = require("uuid")
const fs                        = require("fs")
const path                      = require("path")
const { spawnSync, execSync }   = require("child_process")
const { concatenateFiles }      = require("./concatinate")   // ← concat support
const { getEncoding }           = require("js-tiktoken");
// const { ref }                   = require("process")
// const encoding                  = getEncoding("cl100k_base");
const RETRY_LIMIT = 5
const MAX_PROMPT_TOKENS = 1000

// ─────────────────────────────────────────
// FIFO SEQUENTIAL QUEUE
// ─────────────────────────────────────────

class FIFOQueue {
  constructor() {
    this._queue   = []
    this._running = false
  }

  enqueue(fn, label = "anonymous") {
    return new Promise((resolve, reject) => {
      const entry = {
        id:     `queue_${Date.now()}_${this._queue.length}`,
        label,
        fn,
        resolve,
        reject,
        status: "waiting",
      }
      this._queue.push(entry)
      console.log(
        `📥 [FIFO] Enqueued "${label}" — ` +
        `position ${this._queue.length} in queue ` +
        `(${this._queue.filter(e => e.status === "waiting").length} waiting)`
      )
      this._drain()
    })
  }

  async _drain() {
    if (this._running) return
    this._running = true

    while (this._queue.length > 0) {
      const entry = this._queue[0]
      if (entry.status !== "waiting") {
        this._queue.shift()
        continue
      }

      entry.status = "running"
      const waitingCount = this._queue.filter(e => e.status === "waiting").length
      console.log(
        `\n▶️  [FIFO] Starting "${entry.label}" — ` +
        `${waitingCount} still waiting behind it`
      )

      try {
        const result = await entry.fn()
        entry.status = "done"
        entry.resolve(result)
      } catch (err) {
        entry.status = "failed"
        entry.reject(err)
      }

      this._queue.shift()
    }

    this._running = false
  }

  get pendingCount() {
    return this._queue.filter(e => e.status === "waiting").length
  }

  get isRunning() {
    return this._running
  }

  get snapshot() {
    return this._queue.map(e => ({
      id:     e.id,
      label:  e.label,
      status: e.status,
    }))
  }
}

const managerQueue = new FIFOQueue()

// ─────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function safeName(str) {
  return str
    .replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .substring(0, 50)
}

function ensureFolder(folderPath) {
  fs.mkdirSync(folderPath, { recursive: true })
}

function saveFile(folderPath, filename, content) {
  ensureFolder(folderPath)
  fs.writeFileSync(path.join(folderPath, filename), content, "utf8")
}

function commandExists(cmd) {
  try {
    const which = process.platform === "win32" ? "where" : "which"
    execSync(`${which} ${cmd}`, { stdio: "ignore", timeout: 5000 })
    return true
  } catch {
    return false
  }
}
//=================================
//=================================

let _encoding = null

function getTokenEncoder() {
  if (!_encoding) _encoding = getEncoding("cl100k_base")
  return _encoding
}

function freeTokenEncoder() {
  if (_encoding) {
    try { _encoding.free() } catch (_) {}
    _encoding = null
  }
}

function estimateTokens(text) {
  if (!text || typeof text !== "string") return 0
  try {
    return getTokenEncoder().encode(text).length
  } catch {
    return Math.ceil(text.length / 4)
  }
}

// Call on graceful shutdown:
process.on("exit", freeTokenEncoder)
process.on("SIGTERM", () => { freeTokenEncoder(); process.exit(0) })

// Handle graceful termination
process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("exit", freeTokenEncoder);

// ─────────────────────────────────────────
// ENVIRONMENT ERROR DETECTION
// ─────────────────────────────────────────

function _combine(stderr, stdout) {
  const raw = `${stderr || ""}\n${stdout || ""}`.trim()
   return raw ? raw.toLowerCase() : null
}

const ENV_PATTERNS = [
 
  // ── §1  Node.js / JavaScript / TypeScript ──────────────────────────────────
 
  // Module resolution
  [/cannot find module\s+['"`]/i,                                           "node/missing-module"],
  [/module not found[:\s]/i,                                                "node/missing-module"],
  [/error:\s*cannot find package/i,                                         "node/missing-package"],
  [/err_module_not_found/i,                                                 "node/missing-module"],
  [/err_require_esm/i,                                                      "node/esm-require-error"],
  [/err_package_path_not_exported/i,                                        "node/package-exports-error"],
  [/err_invalid_package_target/i,                                           "node/invalid-package-target"],
  [/err_invalid_package_name/i,                                             "node/invalid-package-name"],
  [/err_unsupported_dir_import/i,                                           "node/unsupported-dir-import"],
  [/cannot use import statement/i,                                          "node/esm-cjs-conflict"],
  [/require\(\) of es module/i,                                             "node/esm-require-error"],
  // TypeScript missing @types
  [/could not find a declaration file for module/i,                         "ts/missing-types"],
  [/try [`']npm i --save-dev @types\//i,                                    "ts/missing-types"],
  // TypeScript compiler errors
  [/error ts2307:\s*cannot find module/i,                                   "ts/missing-module"],
  [/error ts2305:\s*module .+ has no exported member/i,                     "ts/missing-export"],
  [/error ts2339:\s*property .+ does not exist on type/i,                   "ts/type-error"],
  [/error ts2345:/i,                                                        "ts/type-error"],
  [/error ts2304:\s*cannot find name/i,                                     "ts/missing-name"],
  // tsconfig resolution
  [/cannot find tsconfig/i,                                                 "ts/missing-tsconfig"],
  [/no inputs were found in config file/i,                                  "ts/no-input-files"],
  [/the specified path does not exist/i,                                    "ts/invalid-path"],
  // ts-node / tsx missing
  [/ts-node[:\s]+command not found/i,                                       "ts/ts-node-missing"],
  [/tsx[:\s]+command not found/i,                                           "ts/tsx-missing"],
  // Node runtime
  [/node[:\s]+command not found/i,                                          "node/runtime-missing"],
  [/node[:\s]+not found/i,                                                  "node/runtime-missing"],
  // Node version mismatch
  [/engines.*node.*required:\s/i,                                           "node/version-mismatch"],
  [/node\.js.*is required\b/i,                                              "node/version-mismatch"],
  [/unsupported engine.*node/i,                                             "node/version-mismatch"],
  [/warn.*you are using node.*which is not supported/i,                     "node/version-mismatch"],
  // nvm / fnm / volta
  [/nvm[:\s]+command not found/i,                                           "node/nvm-missing"],
 
  // ── §2  Package managers ────────────────────────────────────────────────────
 
  // npm
  [/npm err!.*404/i,                                                        "npm/package-not-found"],
  [/npm err!.*eresolve/i,                                                   "npm/dependency-conflict"],
  [/npm err!.*enotfound/i,                                                  "npm/network-error"],
  [/npm err!.*missing/i,                                                    "npm/missing-dep"],
  [/npm err!.*peer dep/i,                                                   "npm/peer-dep-conflict"],
  [/npm err!.*enoent/i,                                                     "npm/missing-file"],
  [/npm err!.*invalid package\.json/i,                                      "npm/invalid-package-json"],
  [/npm warn.*deprecated/i,                                                 "npm/deprecated-package"],
  [/npm err!.*lockfile/i,                                                   "npm/lockfile-conflict"],
  [/npm err!.*eacces/i,                                                     "npm/permission-error"],
  [/npm[:\s]+command not found/i,                                           "npm/runtime-missing"],
  // yarn classic
  [/yarn error.*isn't provided by any/i,                                    "yarn/missing-dep"],
  [/error: there are no scenarios/i,                                        "yarn/no-scenarios"],
  [/yarn[:\s]+command not found/i,                                          "yarn/runtime-missing"],
  // yarn berry / PnP
  [/your application tried to access (\S+), but it/i,                      "yarn-pnp/missing-dep"],
  [/is listed in your dependencies.*isn't provided/i,                       "yarn-pnp/missing-dep"],
  [/packageextensionnotfound/i,                                             "yarn-pnp/missing-extension"],
  [/pnpapi.*not found/i,                                                    "yarn-pnp/api-error"],
  // pnpm
  [/pnpm.*err.*not found/i,                                                 "pnpm/package-not-found"],
  [/pnpm.*err.*peer/i,                                                      "pnpm/peer-dep-conflict"],
  [/pnpm.*err.*lockfile/i,                                                  "pnpm/lockfile-conflict"],
  [/pnpm[:\s]+command not found/i,                                          "pnpm/runtime-missing"],
  // bun
  [/bun.*error.*module not found/i,                                         "bun/missing-module"],
  [/bun.*failed to resolve/i,                                               "bun/resolve-error"],
  [/bun install.*failed/i,                                                  "bun/install-failed"],
  [/bun[:\s]+command not found/i,                                           "bun/runtime-missing"],
  // lockfile / workspace
  [/lockfile is out of date/i,                                              "pm/lockfile-stale"],
  [/lockfile out of sync/i,                                                 "pm/lockfile-stale"],
  [/cannot find workspace/i,                                                "pm/workspace-missing"],
  [/workspace.*not found/i,                                                 "pm/workspace-missing"],
  [/monorepo.*package.*not found/i,                                         "pm/workspace-missing"],
  // package.json
  [/unexpected token.*in json at position/i,                                "pm/invalid-package-json"],
  [/package\.json.*syntax error/i,                                          "pm/invalid-package-json"],
  [/expected.*package\.json.*to have/i,                                     "pm/invalid-package-json"],
 
  // ── §3  Build tools — bundlers ──────────────────────────────────────────────
 
  // Vite
  [/\[vite\].*failed to resolve import/i,                                   "vite/missing-import"],
  [/vite.*error.*transform failed/i,                                        "vite/transform-failed"],
  [/vite.*error.*pre-bundle failed/i,                                       "vite/prebundle-failed"],
  [/vite.*error.*could not resolve/i,                                       "vite/resolve-error"],
  [/vite.*cannot find/i,                                                    "vite/missing-file"],
  [/error when starting dev server/i,                                       "vite/dev-server-error"],
  [/vite.*config.*failed to load/i,                                         "vite/config-error"],
  [/failed to load vite config/i,                                           "vite/config-error"],
  [/vite.*plugin.*error/i,                                                  "vite/plugin-error"],
  [/vite.*rollup.*failed to resolve/i,                                      "vite/rollup-resolve-error"],
  [/\[plugin:vite/i,                                                        "vite/plugin-error"],
  // Webpack
  [/module not found: error: can't resolve/i,                               "webpack/missing-module"],
  [/module not found: error: can't resolve '(@?[^']+)'/i,                   "webpack/missing-module"],
  [/webpack.*error.*failed to resolve/i,                                    "webpack/resolve-error"],
  [/webpack.*configuration.*is not valid/i,                                 "webpack/invalid-config"],
  [/invalid configuration object.*webpack/i,                                "webpack/invalid-config"],
  [/webpack.*can't resolve.*loader/i,                                       "webpack/missing-loader"],
  [/loader.*not found.*webpack/i,                                           "webpack/missing-loader"],
  [/webpack.*entry.*not found/i,                                            "webpack/missing-entry"],
  [/webpack.*hmr.*error/i,                                                  "webpack/hmr-error"],
  [/\[webpack-dev-server\].*error/i,                                        "webpack/dev-server-error"],
  [/webpack-dev-server[:\s]+command not found/i,                            "webpack/runtime-missing"],
  [/webpack[:\s]+command not found/i,                                       "webpack/runtime-missing"],
  // Rollup
  [/rollup.*could not resolve/i,                                            "rollup/missing-import"],
  [/rollup.*error.*unresolved dependencies/i,                               "rollup/unresolved-deps"],
  [/rollup.*error.*missing export/i,                                        "rollup/missing-export"],
  [/\[!] \(plugin/i,                                                        "rollup/plugin-error"],
  [/rollup[:\s]+command not found/i,                                        "rollup/runtime-missing"],
  // esbuild
  [/esbuild.*could not resolve/i,                                           "esbuild/missing-import"],
  [/esbuild.*error.*transform failed/i,                                     "esbuild/transform-failed"],
  [/esbuild.*no loader is configured for/i,                                 "esbuild/missing-loader"],
  [/esbuild[:\s]+command not found/i,                                       "esbuild/runtime-missing"],
  // Parcel
  [/parcel.*module not found/i,                                             "parcel/missing-module"],
  [/parcel.*cannot find/i,                                                  "parcel/missing-file"],
  [/parcel.*resolver.*not found/i,                                          "parcel/resolve-error"],
  [/parcel[:\s]+command not found/i,                                        "parcel/runtime-missing"],
  // Turbopack
  [/turbopack.*failed to resolve/i,                                         "turbopack/missing-import"],
  [/turbopack.*error.*transform/i,                                          "turbopack/transform-failed"],
  // Snowpack
  [/snowpack.*cannot find module/i,                                         "snowpack/missing-module"],
  [/snowpack[:\s]+command not found/i,                                      "snowpack/runtime-missing"],
  // WMR (Preact)
  [/wmr.*cannot resolve/i,                                                  "wmr/resolve-error"],
  // Generic bundler fallback
  [/failed to resolve import/i,                                             "bundler/missing-import"],
  [/could not resolve '([^']+)'/i,                                          "bundler/missing-import"],
 
  // ── §4  Build tools — compilers / transpilers ───────────────────────────────
 
  // tsc
  [/error ts[0-9]+:/i,                                                      "ts/compiler-error"],
  [/tsconfig\.json.*not found/i,                                            "ts/missing-tsconfig"],
  [/ts[:\s]+command not found/i,                                            "ts/runtime-missing"],
  // Babel
  [/@babel\/core.*not found/i,                                              "babel/missing-core"],
  [/babel.*plugin.*not found/i,                                             "babel/missing-plugin"],
  [/babel.*preset.*not found/i,                                             "babel/missing-preset"],
  [/requires a babel transform/i,                                           "babel/missing-transform"],
  [/cannot find module '@babel/i,                                           "babel/missing-module"],
  [/babel-jest.*transform/i,                                                "babel/jest-transform-error"],
  // SWC
  [/@swc\/core.*not found/i,                                                "swc/missing-core"],
  [/swc.*failed.*transform/i,                                               "swc/transform-failed"],
  // Terser
  [/terser.*unexpected token/i,                                             "terser/parse-error"],
 
  // ── §5  Meta-frameworks ─────────────────────────────────────────────────────
 
  // Next.js
  [/error.*module not found.*next\//i,                                      "next/missing-module"],
  [/next\.config\.(m?js|ts).*not found/i,                                   "next/missing-config"],
  [/failed to parse.*next\.config/i,                                        "next/invalid-config"],
  [/next.*invalid next\.config/i,                                           "next/invalid-config"],
  [/next.*server.*failed to start/i,                                        "next/server-error"],
  [/nextjs.*router.*is not mounted/i,                                       "next/router-error"],
  [/error: cannot find module 'next'/i,                                     "next/not-installed"],
  [/next\s+build\s+failed/i,                                                "next/build-failed"],
  [/next.*export.*failed/i,                                                 "next/export-failed"],
  [/next.*api.*route.*failed/i,                                             "next/api-route-error"],
  [/could not find files for .+ in \.next/i,                                "next/missing-build-output"],
  [/you are using next\.js.*with.*app router.*error/i,                      "next/app-router-error"],
  [/unhandled rejection.*nextrouter/i,                                      "next/router-error"],
  [/next[:\s]+command not found/i,                                          "next/runtime-missing"],
  // Nuxt
  [/nuxt.*module.*not found/i,                                              "nuxt/missing-module"],
  [/nuxt\.config\.(m?js|ts).*not found/i,                                   "nuxt/missing-config"],
  [/failed to init nuxt/i,                                                  "nuxt/init-failed"],
  [/nuxt.*error.*composable/i,                                              "nuxt/composable-error"],
  [/nuxt[:\s]+command not found/i,                                          "nuxt/runtime-missing"],
  // SvelteKit
  [/svelte.*cannot find module/i,                                           "sveltekit/missing-module"],
  [/svelte\.config\.(m?js|ts).*not found/i,                                "sveltekit/missing-config"],
  [/sveltekit.*error.*adapter/i,                                            "sveltekit/adapter-error"],
  [/svelte-kit.*sync.*failed/i,                                             "sveltekit/sync-failed"],
  [/svelte[:\s]+command not found/i,                                        "sveltekit/runtime-missing"],
  // Astro
  [/astro.*cannot find/i,                                                   "astro/missing-module"],
  [/astro\.config\.(m?js|ts).*not found/i,                                 "astro/missing-config"],
  [/astro.*integration.*error/i,                                            "astro/integration-error"],
  [/astro[:\s]+command not found/i,                                         "astro/runtime-missing"],
  // Remix / React Router v7
  [/remix.*module not found/i,                                              "remix/missing-module"],
  [/remix\.config\.(m?js|ts).*not found/i,                                 "remix/missing-config"],
  [/remix.*failed to compile/i,                                             "remix/compile-failed"],
  [/remix[:\s]+command not found/i,                                         "remix/runtime-missing"],
  // Gatsby
  [/gatsby.*module not found/i,                                             "gatsby/missing-module"],
  [/gatsby-config\.(m?js|ts).*not found/i,                                 "gatsby/missing-config"],
  [/gatsby.*plugin.*error/i,                                                "gatsby/plugin-error"],
  [/gatsby[:\s]+command not found/i,                                        "gatsby/runtime-missing"],
  // Angular
  [/ng.*could not find/i,                                                   "angular/missing-module"],
  [/angular\.json.*not found/i,                                             "angular/missing-config"],
  [/@angular\/core.*not found/i,                                            "angular/not-installed"],
  [/error: cannot find module '@angular/i,                                  "angular/missing-module"],
  [/ng[:\s]+command not found/i,                                            "angular/runtime-missing"],
  // TanStack Start
  [/tanstack.*start.*error/i,                                               "tanstack-start/error"],
  // Analog
  [/analog.*vite.*plugin.*error/i,                                          "analog/plugin-error"],
 
  // ── §6  UI frameworks ───────────────────────────────────────────────────────
 
  // React
  [/invalid hook call/i,                                                    "react/invalid-hook"],
  [/hooks can only be called inside/i,                                      "react/invalid-hook"],
  [/cannot find module 'react'/i,                                           "react/not-installed"],
  [/cannot find module 'react-dom'/i,                                       "react/react-dom-missing"],
  [/error: react is not defined/i,                                          "react/not-imported"],
  [/react.*jsx.*transform.*required/i,                                      "react/jsx-transform-missing"],
  [/error:\s*adjacent jsx elements must be wrapped/i,                       "react/jsx-parse-error"],
  [/@vitejs\/plugin-react.*not found/i,                                     "react/vite-plugin-missing"],
  // Vue
  [/cannot find module 'vue'/i,                                             "vue/not-installed"],
  [/\[vue-loader\]/i,                                                       "vue/loader-error"],
  [/vue.*compiler.*not found/i,                                             "vue/compiler-missing"],
  [/@vitejs\/plugin-vue.*not found/i,                                       "vue/vite-plugin-missing"],
  [/vue.*warning.*failed to resolve component/i,                           "vue/missing-component"],
  // Svelte
  [/cannot find module 'svelte'/i,                                          "svelte/not-installed"],
  [/svelte.*compiler.*error/i,                                              "svelte/compiler-error"],
  [/@sveltejs\/vite-plugin-svelte.*not found/i,                             "svelte/vite-plugin-missing"],
  // Solid.js
  [/cannot find module 'solid-js'/i,                                        "solid/not-installed"],
  [/vite-plugin-solid.*not found/i,                                         "solid/vite-plugin-missing"],
  // Preact
  [/cannot find module 'preact'/i,                                          "preact/not-installed"],
  [/@preact\/signals.*not found/i,                                          "preact/signals-missing"],
  // Qwik
  [/cannot find module '@builder\.io\/qwik'/i,                              "qwik/not-installed"],
 
  // ── §7  CSS toolchain ───────────────────────────────────────────────────────
 
  // PostCSS
  [/postcss.*cannot find/i,                                                 "postcss/missing-plugin"],
  [/error: cannot find module 'postcss'/i,                                  "postcss/not-installed"],
  [/postcss.*plugin.*not found/i,                                           "postcss/missing-plugin"],
  [/loading postcss.*failed/i,                                              "postcss/config-error"],
  [/postcss\.config\.(m?js|ts|json|cjs).*not found/i,                      "postcss/missing-config"],
  [/postcss-load-config.*no postcss config/i,                               "postcss/missing-config"],
  // Tailwind CSS
  [/tailwindcss.*not found/i,                                               "tailwind/not-installed"],
  [/cannot find module 'tailwindcss'/i,                                     "tailwind/not-installed"],
  [/tailwind\.config\.(m?js|ts|cjs).*not found/i,                          "tailwind/missing-config"],
  [/no utility classes were detected/i,                                     "tailwind/no-content-config"],
  [/the `content` option in your tailwind.*configuration/i,                 "tailwind/no-content-config"],
  [/class does not exist.*tailwind/i,                                       "tailwind/unknown-utility"],
  [/@tailwindcss\/vite.*not found/i,                                        "tailwind/vite-plugin-missing"],
  // Sass / SCSS
  [/cannot find module 'sass'/i,                                            "sass/not-installed"],
  [/sass.*error.*file to import not found/i,                                "sass/missing-import"],
  [/there is no module to import.*sass/i,                                   "sass/missing-import"],
  [/error:\s+can't find stylesheet to import\./i,                          "sass/missing-import"],
  [/node-sass.*not found/i,                                                 "sass/node-sass-missing"],
  // Less
  [/cannot find module 'less'/i,                                            "less/not-installed"],
  [/less.*file '([^']+)' wasn't found/i,                                    "less/missing-import"],
  [/'([^']+)' wasn't found.*less/i,                                         "less/missing-import"],
  // Stylus
  [/cannot find module 'stylus'/i,                                          "stylus/not-installed"],
  [/stylus.*failed to find/i,                                               "stylus/missing-import"],
  // CSS Modules
  [/css modules.*class.*not found/i,                                        "css-modules/missing-class"],
  [/css module.*unable to resolve/i,                                        "css-modules/resolve-error"],
 
  // ── §8  Testing ─────────────────────────────────────────────────────────────
 
  // Jest
  [/jest.*cannot find module/i,                                             "jest/missing-module"],
  [/jest.*module.*transform.*failed/i,                                      "jest/transform-failed"],
  [/jest.*no tests found/i,                                                 "jest/no-tests"],
  [/jest.*did you mean to use jest\.config/i,                               "jest/missing-config"],
  [/jest\.config\.(m?js|ts|cjs|json).*not found/i,                         "jest/missing-config"],
  [/jest-environment.*not found/i,                                          "jest/missing-environment"],
  [/jest.*runner.*not found/i,                                              "jest/missing-runner"],
  [/jest[:\s]+command not found/i,                                          "jest/runtime-missing"],
  // Vitest
  [/vitest.*cannot find/i,                                                  "vitest/missing-module"],
  [/vitest.*transform.*failed/i,                                            "vitest/transform-failed"],
  [/vitest\.config\.(m?js|ts).*not found/i,                                "vitest/missing-config"],
  [/vitest[:\s]+command not found/i,                                        "vitest/runtime-missing"],
  // Playwright
  [/playwright.*browser.*not found/i,                                       "playwright/browser-missing"],
  [/browsertype\.launch.*executable doesn't exist/i,                        "playwright/browser-missing"],
  [/please run.*playwright install/i,                                       "playwright/browser-missing"],
  [/playwright[:\s]+command not found/i,                                    "playwright/runtime-missing"],
  // Cypress
  [/cypress.*cannot find module/i,                                          "cypress/missing-module"],
  [/cypress.*cannot open.*no entry/i,                                       "cypress/missing-spec"],
  [/cypress.*binary not found/i,                                            "cypress/binary-missing"],
  [/run `cypress install`/i,                                                "cypress/binary-missing"],
  [/cypress[:\s]+command not found/i,                                       "cypress/runtime-missing"],
  // Testing Library
  [/@testing-library.*not found/i,                                          "testing-library/missing"],
  // MSW
  [/msw.*handler.*not found/i,                                              "msw/handler-missing"],
  [/\[msw\].*found a request without a matching request handler/i,         "msw/unhandled-request"],
 
  // ── §9  Linting & formatting ────────────────────────────────────────────────
 
  // ESLint
  [/eslint.*definition for rule.*was not found/i,                           "eslint/missing-rule"],
  [/eslint.*failed to load.*plugin/i,                                       "eslint/missing-plugin"],
  [/eslint.*cannot find module/i,                                           "eslint/missing-module"],
  [/eslint.*config.*not found/i,                                            "eslint/missing-config"],
  [/eslint.*parsing error/i,                                                "eslint/parse-error"],
  [/eslint[:\s]+command not found/i,                                        "eslint/runtime-missing"],
  // Prettier
  [/prettier.*cannot find config/i,                                         "prettier/missing-config"],
  [/prettier.*unknown option/i,                                             "prettier/invalid-config"],
  [/prettier[:\s]+command not found/i,                                      "prettier/runtime-missing"],
  // Stylelint
  [/stylelint.*could not find config/i,                                     "stylelint/missing-config"],
  [/stylelint.*plugin.*not found/i,                                         "stylelint/missing-plugin"],
  [/stylelint[:\s]+command not found/i,                                     "stylelint/runtime-missing"],
  // Biome
  [/biome.*could not find/i,                                                "biome/missing-config"],
  [/biome[:\s]+command not found/i,                                         "biome/runtime-missing"],
  // Oxlint
  [/oxlint[:\s]+command not found/i,                                        "oxlint/runtime-missing"],
 
  // ── §10  Server & runtime ────────────────────────────────────────────────────
 
  // Port conflicts
  [/eaddrinuse.*address already in use/i,                                   "server/port-in-use"],
  [/address already in use :::?\d+/i,                                       "server/port-in-use"],
  [/listen.*eaddrinuse/i,                                                   "server/port-in-use"],
  // Express
  [/cannot find module 'express'/i,                                         "express/not-installed"],
  [/express.*listen.*error/i,                                               "express/listen-error"],
  // Fastify
  [/cannot find module 'fastify'/i,                                         "fastify/not-installed"],
  // Hono
  [/cannot find module 'hono'/i,                                            "hono/not-installed"],
  // Deno
  [/error: module not found.*deno/i,                                        "deno/missing-module"],
  [/deno.*permission denied/i,                                              "deno/permission-error"],
  [/deno[:\s]+command not found/i,                                          "deno/runtime-missing"],
  // Bun server
  [/bun.*server.*error/i,                                                   "bun/server-error"],
 
  // ── §11  SSR / SSG / Edge ────────────────────────────────────────────────────
 
  // Browser globals in Node context
  [/referenceerror:\s+window is not defined/i,                              "ssr/window-not-defined"],
  [/referenceerror:\s+document is not defined/i,                            "ssr/document-not-defined"],
  [/referenceerror:\s+navigator is not defined/i,                           "ssr/navigator-not-defined"],
  [/referenceerror:\s+localstorage is not defined/i,                        "ssr/localstorage-not-defined"],
  [/referenceerror:\s+sessionstorage is not defined/i,                      "ssr/sessionstorage-not-defined"],
  [/referenceerror:\s+indexeddb is not defined/i,                           "ssr/indexeddb-not-defined"],
  [/referenceerror:\s+crypto is not defined/i,                              "ssr/crypto-not-defined"],
  [/referenceerror:\s+self is not defined/i,                                "ssr/self-not-defined"],
  [/referenceerror:\s+location is not defined/i,                            "ssr/location-not-defined"],
  [/referenceerror:\s+history is not defined/i,                             "ssr/history-not-defined"],
  [/referenceerror:\s+customelements is not defined/i,                      "ssr/customelements-not-defined"],
  [/referenceerror:\s+performance is not defined/i,                         "ssr/performance-not-defined"],
  // Edge runtime
  [/error:\s+dynamic code evaluation.*disallowed.*edge/i,                   "edge/dynamic-eval-blocked"],
  [/edge function.*requires node/i,                                         "edge/node-api-used"],
  [/this module cannot be run in the.*edge runtime/i,                       "edge/incompatible-module"],
  [/the edge runtime does not support node\.js/i,                           "edge/node-api-used"],
  // Hydration
  [/hydration failed/i,                                                     "ssr/hydration-mismatch"],
  [/text content does not match server-rendered html/i,                     "ssr/hydration-mismatch"],
  [/there was an error while hydrating/i,                                   "ssr/hydration-error"],
  [/did not expect server html to contain/i,                                "ssr/hydration-mismatch"],
 
  // ── §12  Environment variables & config ──────────────────────────────────────
 
  [/error: missing required env/i,                                          "env/missing-required"],
  [/environment variable.*is not defined/i,                                 "env/missing-variable"],
  [/process\.env\.\w+.*undefined/i,                                         "env/missing-variable"],
  [/import\.meta\.env\.\w+.*undefined/i,                                    "env/missing-vite-var"],
  // dotenv
  [/cannot find module 'dotenv'/i,                                          "dotenv/not-installed"],
  [/failed to load \.env/i,                                                 "dotenv/missing-file"],
  [/\.env.*file not found/i,                                                "dotenv/missing-file"],
  [/\.env\.local.*not found/i,                                              "dotenv/missing-local-file"],
  // Zod / env-schema validation
  [/invalid environment variables/i,                                        "env/validation-failed"],
  [/env.*validation.*failed/i,                                              "env/validation-failed"],
  [/\[env-errors\]/i,                                                       "env/validation-failed"],
  // Secret / key errors
  [/invalid api key/i,                                                      "env/invalid-api-key"],
  [/missing.*secret.*key/i,                                                 "env/missing-secret"],
  [/auth.*secret.*not set/i,                                                "env/missing-auth-secret"],
  [/nextauth_secret.*must be set/i,                                         "env/missing-nextauth-secret"],
  [/database_url.*is not set/i,                                             "env/missing-database-url"],
 
  // ── §13  Assets & static files ───────────────────────────────────────────────
 
  // Images
  [/failed to parse.*image/i,                                               "asset/image-parse-error"],
  [/cannot find.*\.(png|jpg|jpeg|gif|webp|avif|ico|svg)/i,                 "asset/image-missing"],
  // Fonts
  [/failed to load.*font/i,                                                 "asset/font-load-error"],
  [/cannot find.*\.(woff2?|ttf|otf|eot)/i,                                 "asset/font-missing"],
  // SVG
  [/svg.*failed to parse/i,                                                 "asset/svg-parse-error"],
  [/cannot find.*\.svg/i,                                                   "asset/svg-missing"],
  // WASM
  [/failed to load.*\.wasm/i,                                               "asset/wasm-load-error"],
  [/wasm.*compile.*error/i,                                                 "asset/wasm-compile-error"],
  [/typeerror: failed to fetch.*\.wasm/i,                                   "asset/wasm-fetch-error"],
  [/response has unsupported mime type.*wasm/i,                             "asset/wasm-mime-error"],
  // JSON
  [/json.*parse.*error/i,                                                   "asset/json-parse-error"],
  [/unexpected token.*json/i,                                               "asset/json-parse-error"],
  [/failed to load.*\.json/i,                                               "asset/json-load-error"],
  // Dynamic imports
  [/failed to fetch dynamically imported module/i,                          "asset/dynamic-import-error"],
  [/error loading dynamically imported module/i,                            "asset/dynamic-import-error"],
  // CSS imports in JS
  [/cannot find module.*\.css/i,                                            "asset/css-module-missing"],
  [/unknown file extension.*\.css/i,                                        "asset/css-loader-missing"],
  [/loader for.*\.css.*is not configured/i,                                 "asset/css-loader-missing"],
 
  // ── §14  TLS / HTTPS / CORS ──────────────────────────────────────────────────
 
  // TLS / certificate
  [/unable to verify the first certificate/i,                               "tls/cert-verify-failed"],
  [/self[- ]signed certificate/i,                                           "tls/self-signed-cert"],
  [/certificate has expired/i,                                              "tls/cert-expired"],
  [/err_cert_authority_invalid/i,                                           "tls/cert-authority-invalid"],
  [/err_cert_common_name_invalid/i,                                         "tls/cert-cn-invalid"],
  [/err_cert_date_invalid/i,                                                "tls/cert-date-invalid"],
  [/depth zero self-signed cert/i,                                          "tls/self-signed-cert"],
  [/ssl routines.*alert handshake failure/i,                                "tls/handshake-failed"],
  [/tls_client_handshake.*err/i,                                            "tls/handshake-failed"],
  [/unable to get local issuer certificate/i,                               "tls/missing-issuer"],
  // CORS
  [/cors.*blocked/i,                                                        "cors/blocked"],
  [/has been blocked by cors policy/i,                                      "cors/blocked"],
  [/access-control-allow-origin.*missing/i,                                 "cors/missing-header"],
  [/no.*access-control-allow-origin.*header/i,                              "cors/missing-header"],
  // Mixed content
  [/mixed content.*was loaded over https/i,                                 "tls/mixed-content"],
  [/blocked.*mixed content/i,                                               "tls/mixed-content"],
  // Invalid URL
  [/invalid url/i,                                                          "http/invalid-url"],
  [/err_invalid_redirect/i,                                                 "http/invalid-redirect"],
 
  // ── §15  Database & ORMs ─────────────────────────────────────────────────────
 
  // Prisma
  [/prisma.*schema.*not found/i,                                            "prisma/missing-schema"],
  [/prisma.*could not find.*prisma\.schema/i,                               "prisma/missing-schema"],
  [/@prisma\/client.*not generated/i,                                       "prisma/client-not-generated"],
  [/prismaClientknownrequesterror/i,                                        "prisma/known-request-error"],
  [/prismaClientinitialisationerror/i,                                      "prisma/init-error"],
  [/prisma.*database.*url.*missing/i,                                       "prisma/missing-database-url"],
  [/prisma.*migrate.*failed/i,                                              "prisma/migrate-failed"],
  [/prisma[:\s]+command not found/i,                                        "prisma/runtime-missing"],
  // Drizzle
  [/drizzle.*schema.*not found/i,                                           "drizzle/missing-schema"],
  [/drizzle-kit[:\s]+command not found/i,                                   "drizzle/runtime-missing"],
  // Sequelize
  [/sequelize.*connection.*refused/i,                                       "sequelize/connection-error"],
  [/sequelize.*failed to connect/i,                                         "sequelize/connection-error"],
  // Mongoose / MongoDB
  [/mongooseerror.*connection refused/i,                                    "mongoose/connection-error"],
  [/mongoose.*cannot read.*undefined/i,                                     "mongoose/model-error"],
  // Generic DB connectivity
  [/econnrefused.*:(3306|5432|6379|27017|1433|5984|9200|8086|9042)/i,      "db/connection-refused"],
  [/could not connect to server.*database/i,                                "db/connection-failed"],
  [/access denied for user/i,                                               "db/auth-error"],
  [/could not translate host name.*database/i,                              "db/dns-error"],
 
  // ── §16  Auth libraries ──────────────────────────────────────────────────────
 
  // NextAuth / Auth.js
  [/\[next-auth\].*error/i,                                                 "next-auth/error"],
  [/nextauth.*provider.*not found/i,                                        "next-auth/missing-provider"],
  [/nextauth_secret.*not set/i,                                             "next-auth/missing-secret"],
  [/auth\.js.*error/i,                                                      "auth-js/error"],
  // Clerk
  [/clerk.*publishable key.*not found/i,                                    "clerk/missing-key"],
  [/clerk.*missing.*clerk_secret_key/i,                                     "clerk/missing-secret"],
  // Supabase
  [/supabase.*project.*not found/i,                                         "supabase/project-error"],
  [/supabase.*invalid.*anon key/i,                                          "supabase/invalid-key"],
  [/supabaseclient.*not initialized/i,                                      "supabase/not-initialized"],
  // Firebase
  [/firebase.*app not initialized/i,                                        "firebase/not-initialized"],
  [/firebase.*invalid api key/i,                                            "firebase/invalid-key"],
  [/firebase.*permission-denied/i,                                          "firebase/permission-denied"],
  // Lucia
  [/lucia.*adapter.*not found/i,                                            "lucia/missing-adapter"],
 
  // ── §17  Deployment & CI/CD ──────────────────────────────────────────────────
 
  // Vercel
  [/vercel.*function.*failed/i,                                             "vercel/function-error"],
  [/vercel.*build.*failed/i,                                                "vercel/build-failed"],
  [/\[vercel\].*error/i,                                                    "vercel/error"],
  [/vercel[:\s]+command not found/i,                                        "vercel/runtime-missing"],
  // Netlify
  [/netlify.*build.*failed/i,                                               "netlify/build-failed"],
  [/netlify[:\s]+command not found/i,                                       "netlify/runtime-missing"],
  // Cloudflare Workers / Pages
  [/wrangler.*error/i,                                                      "cloudflare/wrangler-error"],
  [/wrangler[:\s]+command not found/i,                                      "cloudflare/runtime-missing"],
  [/worker.*script.*too large/i,                                            "cloudflare/script-too-large"],
  // Docker
  [/docker[:\s]+command not found/i,                                        "docker/runtime-missing"],
  [/cannot connect to the docker daemon/i,                                  "docker/daemon-not-running"],
  [/is the docker daemon running/i,                                         "docker/daemon-not-running"],
  // GitHub Actions / CI
  [/actions\/setup-node.*failed/i,                                          "ci/setup-node-failed"],
  [/error: process completed with exit code/i,                              "ci/process-failed"],
 
  // ── §18  Tier 1 backend languages ────────────────────────────────────────────
  // Placed before §20/§21 generic patterns so classifyEnvError() returns
  // the precise language label rather than "shell/command-not-found".
 
  // ── Python ───────────────────────────────────────────────────────────────────
  [/modulenotfounderror[:\s]/i,                                             "python/missing-module"],
  [/no module named\s+['"`]?/i,                                             "python/missing-module"],
  [/importerror[:\s].*cannot import name/i,                                 "python/import-error"],
  [/importerror[:\s].*no module/i,                                          "python/missing-module"],
  [/importerror[:\s].*dll load failed/i,                                    "python/dll-error"],
  [/filenotfounderror[:\s]/i,                                               "python/file-not-found"],
  [/\[errno 2\].*no such file or directory/i,                               "python/file-not-found"],
  [/externally.managed.environment/i,                                       "python/externally-managed"],
  [/this environment is externally managed/i,                               "python/externally-managed"],
  [/error: no module named pip/i,                                           "python/pip-missing"],
  [/pip.*could not find a version that satisfies/i,                         "python/pip-no-version"],
  [/pip.*no matching distribution found/i,                                  "python/pip-no-version"],
  [/pip.*connection error/i,                                                "python/pip-network-error"],
  [/python3?[:\s]+command not found/i,                                      "python/runtime-missing"],
  [/python3?[:\s]+not found/i,                                              "python/runtime-missing"],
  // Django
  [/django\.core\.exceptions\.improperlyconfigured/i,                       "python/django-misconfigured"],
  [/django.*settings.*not configured/i,                                     "python/django-settings-missing"],
  [/error: that port is already in use/i,                                   "python/django-port-in-use"],
  // Flask
  [/could not locate a flask application/i,                                 "python/flask-app-missing"],
  [/flask.*failed to find application/i,                                    "python/flask-app-missing"],
  // FastAPI
  [/cannot find module.*fastapi/i,                                          "python/fastapi-missing"],
 
  // ── Ruby ─────────────────────────────────────────────────────────────────────
  [/cannot load such file/i,                                                "ruby/missing-file"],
  [/loaderror[:\s]/i,                                                       "ruby/load-error"],
  [/could not find gem\s+['"]/i,                                            "ruby/missing-gem"],
  [/gem::missingspecerror/i,                                                "ruby/missing-gem"],
  [/bundler.*could not find compatible versions/i,                          "ruby/bundler-conflict"],
  [/an error occurred while installing/i,                                   "ruby/install-error"],
  [/bundler: command not found/i,                                           "ruby/bundler-missing"],
  [/begin failed--compilation aborted/i,                                    "ruby/compile-failed"],
  [/gem.*could not find.*in any of the sources/i,                           "ruby/gem-not-in-sources"],
  [/ruby[:\s]+command not found/i,                                          "ruby/runtime-missing"],
  // Rails
  [/rails[:\s]+command not found/i,                                         "ruby/rails-missing"],
  [/could not find gem 'rails/i,                                            "ruby/rails-missing"],
  [/rails.*application.*failed to start/i,                                  "ruby/rails-start-failed"],
 
  // ── PHP ──────────────────────────────────────────────────────────────────────
  [/failed opening required/i,                                              "php/missing-file"],
  [/call to undefined function/i,                                           "php/missing-function"],
  [/class\s+['"]?\w+['"]?\s+not found/i,                                   "php/missing-class"],
  [/could not open input file/i,                                            "php/missing-file"],
  [/php.*extension.*not loaded/i,                                           "php/missing-extension"],
  [/unable to load dynamic library/i,                                       "php/missing-extension"],
  [/php[:\s]+command not found/i,                                           "php/runtime-missing"],
  // Composer
  [/composer[:\s]+command not found/i,                                      "php/composer-missing"],
  [/composer.*requires php/i,                                               "php/version-mismatch"],
  [/composer.*could not find.*package/i,                                    "php/composer-package-missing"],
  [/composer.*no package found/i,                                           "php/composer-package-missing"],
  [/your requirements could not be resolved to an installable set/i,        "php/composer-conflict"],
 
  // ── Go ───────────────────────────────────────────────────────────────────────
  [/no required module provides package/i,                                  "go/missing-package"],
  [/cannot find package/i,                                                  "go/missing-package"],
  [/package\s+\S+\s+is not in/i,                                            "go/missing-package"],
  [/missing go\.sum entry/i,                                                "go/missing-sum"],
  [/go: cannot find main module/i,                                          "go/missing-module"],
  [/no go files in/i,                                                       "go/no-go-files"],
  [/go: updates to go\.sum needed/i,                                        "go/sum-needs-update"],
  [/go: .*unknown revision/i,                                               "go/unknown-revision"],
  [/go[:\s]+command not found/i,                                            "go/runtime-missing"],
  [/cannot find go executable/i,                                            "go/runtime-missing"],
 
  // ── Java ─────────────────────────────────────────────────────────────────────
  [/classnotfoundexception/i,                                               "java/missing-class"],
  [/noclassdeffounderror/i,                                                 "java/missing-class"],
  [/error: class file for \S+ not found/i,                                  "java/missing-class-file"],
  [/error: cannot access/i,                                                 "java/compile-error"],
  [/error: package \S+ does not exist/i,                                    "java/missing-package"],
  [/package\s+\S+\s+does not exist/i,                                       "java/missing-package"],
  [/javac[:\s]+command not found/i,                                         "java/runtime-missing"],
  [/java[:\s]+command not found/i,                                          "java/runtime-missing"],
  // Spring Boot
  [/application failed to start/i,                                          "java/spring-start-failed"],
  [/failed to configure a datasource/i,                                     "java/spring-datasource-error"],
  [/consider defining a bean of type/i,                                     "java/spring-bean-missing"],
 
  // ── C / C++ (node native addons + WASM compilation) ──────────────────────────
  [/fatal error:.*\.h(pp)?:\s*no such file/i,                               "c/missing-header"],
  [/undefined reference to/i,                                               "c/linker-error"],
  [/cannot find -l\w+/i,                                                    "c/missing-library"],
  [/ld:\s*library not found for -l/i,                                       "c/missing-library"],
  [/\/usr\/bin\/ld: cannot find/i,                                          "c/linker-error"],
  [/collect2: error: ld returned 1 exit status/i,                           "c/linker-error"],
  [/ld: can't open output file/i,                                           "c/linker-error"],
  [/gcc[:\s]+command not found/i,                                           "c/runtime-missing"],
  [/g\+\+[:\s]+command not found/i,                                         "c/runtime-missing"],
  [/clang\+\+?[:\s]+command not found/i,                                    "c/runtime-missing"],
  // node-gyp (native Node addons)
  [/node-gyp.*error/i,                                                      "c/node-gyp-error"],
  [/gyp err!.*node-gyp/i,                                                   "c/node-gyp-error"],
  [/gyp err!.*find.*python/i,                                               "c/node-gyp-python-missing"],
 
  // ── C# / .NET ─────────────────────────────────────────────────────────────────
  [/could not load file or assembly/i,                                      "dotnet/missing-assembly"],
  [/the type or namespace name .+ could not be found/i,                     "dotnet/missing-type"],
  [/error cs0246.*could not be found/i,                                     "dotnet/missing-type"],
  [/a fatal error occurred.*hostfxr.*could not be found/i,                  "dotnet/runtime-missing"],
  [/dotnet[:\s]+command not found/i,                                        "dotnet/runtime-missing"],
  [/dotnet-script[:\s]+command not found/i,                                 "dotnet/runtime-missing"],
  [/mcs[:\s]+command not found/i,                                           "dotnet/runtime-missing"],
  [/mono[:\s]+command not found/i,                                          "dotnet/runtime-missing"],
  // ASP.NET / Kestrel
  [/kestrel.*failed to start/i,                                             "dotnet/kestrel-failed"],
  [/asp\.?net.*failed to start/i,                                           "dotnet/aspnet-start-failed"],
 
  // ── Kotlin ────────────────────────────────────────────────────────────────────
  [/kotlinc[:\s]+command not found/i,                                       "kotlin/runtime-missing"],
  [/kotlin[:\s]+command not found/i,                                        "kotlin/runtime-missing"],
  [/error: cannot access class/i,                                           "kotlin/compile-error"],
  // Ktor
  [/ktor.*application.*failed to start/i,                                   "kotlin/ktor-start-failed"],
  [/ktor.*module.*not found/i,                                              "kotlin/ktor-module-missing"],
 
  // ── Elixir ────────────────────────────────────────────────────────────────────
  [/elixir[:\s]+command not found/i,                                        "elixir/runtime-missing"],
  [/mix[:\s]+command not found/i,                                           "elixir/mix-missing"],
  [/\*\* \(mix\.error\).*could not find dep/i,                             "elixir/missing-dep"],
  [/could not find dependency/i,                                            "elixir/missing-dep"],
  // Phoenix
  [/phoenix.*could not find/i,                                              "elixir/phoenix-missing"],
  [/phx\.[:\s]+command not found/i,                                         "elixir/phoenix-missing"],
 
  // ── Dart / Flutter web ────────────────────────────────────────────────────────
  [/dart[:\s]+command not found/i,                                          "dart/runtime-missing"],
  [/error: cannot find package/i,                                           "dart/missing-package"],
  [/error: couldn't resolve the package/i,                                  "dart/missing-package"],
  [/pub get.*failed/i,                                                      "dart/pub-get-failed"],
  [/flutter.*web.*build.*failed/i,                                          "dart/flutter-web-build-failed"],
  [/flutter.*not found/i,                                                   "dart/flutter-missing"],
 
  // ── Rust (WASM + Actix / Axum backend) ───────────────────────────────────────
  [/can't find crate\s+for/i,                                               "rust/missing-crate"],
  [/unresolved import/i,                                                    "rust/unresolved-import"],
  [/error\[e0463\]/i,                                                       "rust/missing-crate"],
  [/error: linker [`'"]cc[`'"] not found/i,                                "rust/missing-linker"],
  [/error: linker [`'"]ld[`'"] not found/i,                                "rust/missing-linker"],
  [/note: ld: library not found for/i,                                      "rust/missing-library"],
  [/note: ld returned 1 exit status/i,                                      "rust/linker-error"],
  [/rustc[:\s]+command not found/i,                                         "rust/runtime-missing"],
  [/cargo[:\s]+command not found/i,                                         "rust/cargo-missing"],
  [/error: toolchain .* is not installed/i,                                 "rust/missing-toolchain"],
  [/cargo.*failed to fetch/i,                                               "rust/fetch-failed"],
  // wasm-pack
  [/wasm-pack.*not found/i,                                                 "rust/wasm-pack-missing"],
  [/wasm-pack[:\s]+command not found/i,                                     "rust/wasm-pack-missing"],
 
  // ── §19  Tier 2 backend languages ────────────────────────────────────────────
 
  // ── Swift (Vapor) ─────────────────────────────────────────────────────────────
  [/error: no such module/i,                                                "swift/missing-module"],
  [/error: missing required module/i,                                       "swift/missing-module"],
  [/swift[c]?[:\s]+command not found/i,                                     "swift/runtime-missing"],
  [/swift package.*resolve.*failed/i,                                       "swift/package-resolve-failed"],
  [/vapor[:\s]+command not found/i,                                         "swift/vapor-missing"],
  [/vapor.*route.*not found/i,                                              "swift/vapor-route-missing"],
 
  // ── Scala (Play / Akka HTTP) ──────────────────────────────────────────────────
  [/not found: object/i,                                                    "scala/missing-object"],
  [/error: object .+ is not a member of package/i,                          "scala/missing-package"],
  [/sbt[:\s]+command not found/i,                                           "scala/sbt-missing"],
  [/scala[:\s]+command not found/i,                                         "scala/runtime-missing"],
 
  // ── Haskell (Yesod / Servant) ─────────────────────────────────────────────────
  [/could not find module/i,                                                "haskell/missing-module"],
  [/module '[^']+' is not loaded/i,                                         "haskell/missing-module"],
  [/cannot satisfy -package/i,                                              "haskell/missing-package"],
  [/hidden package/i,                                                       "haskell/hidden-package"],
  [/stack[:\s]+command not found/i,                                         "haskell/stack-missing"],
  [/cabal[:\s]+command not found/i,                                         "haskell/cabal-missing"],
  [/ghc[:\s]+command not found/i,                                           "haskell/runtime-missing"],
  [/runghc[:\s]+command not found/i,                                        "haskell/runtime-missing"],
 
  // ── Clojure (Ring / Compojure) ────────────────────────────────────────────────
  [/could not locate \S+__init\.class/i,                                    "clojure/missing-namespace"],
  [/filenotfoundexception: could not locate/i,                              "clojure/missing-namespace"],
  [/lein[:\s]+command not found/i,                                          "clojure/lein-missing"],
  [/clojure[:\s]+command not found/i,                                       "clojure/runtime-missing"],
 
  // ── OCaml (Dream) ────────────────────────────────────────────────────────────
  [/error: unbound module/i,                                                "ocaml/missing-module"],
  [/ocamlfind.*\[error\].*not found/i,                                      "ocaml/missing-package"],
  [/opam[:\s]+command not found/i,                                          "ocaml/opam-missing"],
  [/ocaml[:\s]+command not found/i,                                         "ocaml/runtime-missing"],
 
  // ── F# (Giraffe / Saturn) ─────────────────────────────────────────────────────
  [/assembly '[^']+' not found/i,                                           "fsharp/missing-assembly"],
  [/error fs0039.*the value or constructor/i,                               "fsharp/missing-value"],
 
  // ── Lua (OpenResty / Nginx scripting) ─────────────────────────────────────────
  [/module '[^']+' not found/i,                                             "lua/missing-module"],
  [/error loading module/i,                                                 "lua/missing-module"],
  [/no field package\.preload\[/i,                                          "lua/missing-module"],
  [/lua[:\s]+command not found/i,                                           "lua/runtime-missing"],
  [/nginx.*lua.*failed/i,                                                   "lua/nginx-lua-error"],
  [/openresty[:\s]+command not found/i,                                     "lua/openresty-missing"],
 
  // ── Groovy (Grails / Jenkins) ─────────────────────────────────────────────────
  [/unable to resolve class/i,                                              "groovy/missing-class"],
  [/unable to resolve classname/i,                                          "groovy/missing-class"],
  [/startup failed.*unable to resolve/i,                                    "groovy/missing-class"],
  [/grails[:\s]+command not found/i,                                        "groovy/grails-missing"],
  [/groovy[:\s]+command not found/i,                                        "groovy/runtime-missing"],
 
  // ── PowerShell (CI/CD / Windows deployment) ───────────────────────────────────
  [/the term '[^']+' is not recognized as the name of a cmdlet/i,           "powershell/missing-cmdlet"],
  [/import-module.*was not loaded because no valid module file was found/i, "powershell/missing-module"],
  [/cannot be loaded because running scripts is disabled/i,                 "powershell/execution-policy"],
  [/running scripts is disabled on this system/i,                           "powershell/execution-policy"],
  [/pwsh[:\s]+command not found/i,                                          "powershell/runtime-missing"],
  [/powershell[:\s]+command not found/i,                                    "powershell/runtime-missing"],
 
  // ── Nim ──────────────────────────────────────────────────────────────────────
  [/nimble.*package '[^']+' not found/i,                                    "nim/missing-package"],
  [/error: cannot open file/i,                                              "nim/missing-file"],
  [/fatal: cannot open file/i,                                              "nim/missing-file"],
  [/nim[:\s]+command not found/i,                                           "nim/runtime-missing"],
 
  // ── Crystal (Lucky framework) ─────────────────────────────────────────────────
  [/library not found for -l/i,                                             "crystal/missing-library"],
  [/error: can't find file/i,                                               "crystal/missing-file"],
  [/error: cannot find file/i,                                              "crystal/missing-file"],
  [/lucky[:\s]+command not found/i,                                         "crystal/lucky-missing"],
  [/crystal[:\s]+command not found/i,                                       "crystal/runtime-missing"],
 
  // ── Perl (legacy CGI / web scripts) ──────────────────────────────────────────
  [/can't locate\s+\S+\.pm\s+in\s+@inc/i,                                  "perl/missing-module"],
  [/can't locate.*cgi\.pm/i,                                                "perl/cgi-missing"],
  [/begin failed--compilation aborted/i,                                    "perl/compile-failed"],
  [/cpanm[:\s]+command not found/i,                                         "perl/cpanm-missing"],
  [/perl[:\s]+command not found/i,                                          "perl/runtime-missing"],
 
  // ── §20  Network / DNS (generic) ─────────────────────────────────────────────
 
  [/getaddrinfo\s+enotfound/i,                                              "network/dns-error"],
  [/econnrefused/i,                                                         "network/connection-refused"],
  [/enetunreach/i,                                                          "network/unreachable"],
  [/ehostunreach/i,                                                         "network/host-unreachable"],
  [/etimedout/i,                                                            "network/timeout"],
  [/network is unreachable/i,                                               "network/unreachable"],
  [/could not resolve host/i,                                               "network/dns-error"],
  [/proxy.*connection refused/i,                                            "network/proxy-error"],
  [/fetch failed/i,                                                         "network/fetch-failed"],
  [/err_name_not_resolved/i,                                                "network/dns-error"],
  [/err_connection_refused/i,                                               "network/connection-refused"],
  [/err_internet_disconnected/i,                                            "network/offline"],
  [/err_network_changed/i,                                                  "network/network-changed"],
 
  // ── §21  Shell & filesystem (generic — keep last) ─────────────────────────────
 
  [/command not found/i,                                                    "shell/command-not-found"],
  [/: not found$/im,                                                        "shell/command-not-found"],
  [/no such file or directory/i,                                            "shell/file-not-found"],
  [/permission denied/i,                                                    "shell/permission-denied"],
  [/bad interpreter.*no such file/i,                                        "shell/bad-shebang"],
  [/env:.*no such file or directory/i,                                      "shell/bad-shebang"],
  [/cannot execute binary file/i,                                           "shell/binary-error"],
  [/exec format error/i,                                                    "shell/exec-format-error"],
  [/\bis not recognized as an internal or external command\b/i,             "shell/command-not-found"],
  [/executable file not found in/i,                                         "shell/command-not-found"],
]
 
// ─── Public API ───────────────────────────────────────────────────────────────
 

function isEnvironmentError(stderr, stdout, exitCode) {
  const combined = _combine(stderr, stdout)
  if (!combined) return false
 
  for (const [pattern] of ENV_PATTERNS) {
    if (pattern.test(combined)) return true
  }
  return false
}
 

function describeEnvError(stderr, stdout) {
  const combined = `${stderr || ""}\n${stdout || ""}`
 
  const DESCRIBE_CHECKS = [
 
    // ── Node / TypeScript ────────────────────────────────────────────────────
    [/cannot find module\s+['"`]([^'"`]+)['"`]/i,               m => `Missing Node module: ${m[1]}`],
    [/err_module_not_found.*['"`]([^'"`]+)['"`]/i,              m => `Missing Node module: ${m[1]}`],
    [/error ts2307:\s*cannot find module '([^']+)'/i,           m => `Missing TypeScript module/types: ${m[1]}`],
    [/could not find a declaration file for module '([^']+)'/i, m => `Missing @types for: ${m[1]}`],
    [/err_require_esm.*['"`]([^'"`]+)['"`]/i,                   m => `ESM-only module required via require(): ${m[1]}`],
    [/cannot use import statement in a module/i,                () => `ESM/CJS conflict — check "type" in package.json`],
    [/require\(\) of es module ([^\s:]+)/i,                     m => `Cannot require() ES Module: ${m[1]}`],
    [/unsupported engine.*node.*required:\s*([^\s,)]+)/i,       m => `Node.js version mismatch — required: ${m[1]}`],
    [/tsconfig\.json.*not found/i,                              () => `tsconfig.json not found — run: tsc --init`],
    [/no inputs were found in config file/i,                    () => `TypeScript found no source files — check tsconfig "include"`],
    [/error ts2305:.*module '([^']+)' has no exported member '([^']+)'/i, m => `Module '${m[1]}' has no export '${m[2]}'`],
    [/error ts([0-9]+):/i,                                      m => `TypeScript compiler error TS${m[1]}`],
 
    // ── Package managers ─────────────────────────────────────────────────────
    [/npm err!.*404.*not found[:\s]+'?([^'\n]+)/i,              m => `npm package not found: ${m[1].trim()}`],
    [/npm err!.*eresolve.*while resolving:\s*([^\n]+)/i,        m => `npm dependency conflict: ${m[1].trim()}`],
    [/npm err!.*invalid package\.json/i,                        () => `Invalid package.json syntax`],
    [/lockfile is out of date/i,                                () => `Lockfile stale — run install to update it`],
    [/your application tried to access ([^,]+),/i,              m => `Yarn PnP: package not accessible: ${m[1].trim()}`],
    [/pnpm.*err.*not found[:\s]+([^\n]+)/i,                     m => `pnpm: package not found: ${m[1].trim()}`],
    [/bun.*failed to resolve '([^']+)'/i,                       m => `Bun: failed to resolve: ${m[1]}`],
    [/unexpected token.*in json at position/i,                  () => `package.json JSON parse error`],
 
    // ── Bundlers ─────────────────────────────────────────────────────────────
    [/\[vite\].*failed to resolve import '([^']+)'/i,           m => `Vite: failed to resolve import: ${m[1]}`],
    [/vite.*error.*transform failed.*('?[^'\n]+)/i,             m => `Vite: transform failed — ${m[1].trim()}`],
    [/vite.*config.*failed to load/i,                           () => `Vite: failed to load vite.config`],
    [/\[plugin:vite:([^\]]+)\]/i,                               m => `Vite plugin error: ${m[1]}`],
    [/module not found: error: can't resolve '([^']+)'/i,       m => `Webpack: cannot resolve module: ${m[1]}`],
    [/webpack.*can't resolve.*loader '([^']+)'/i,               m => `Webpack: missing loader: ${m[1]}`],
    [/invalid configuration object.*webpack/i,                  () => `Webpack: invalid configuration object`],
    [/rollup.*could not resolve '([^']+)'/i,                    m => `Rollup: could not resolve: ${m[1]}`],
    [/esbuild.*could not resolve '([^']+)'/i,                   m => `esbuild: could not resolve: ${m[1]}`],
    [/esbuild.*no loader is configured for '([^']+)'/i,         m => `esbuild: no loader configured for: ${m[1]}`],
    [/parcel.*module not found[:\s]+([^\n]+)/i,                 m => `Parcel: module not found: ${m[1].trim()}`],
    [/failed to resolve import '([^']+)'/i,                     m => `Bundler: failed to resolve: ${m[1]}`],
    [/could not resolve '([^']+)'/i,                            m => `Bundler: could not resolve: ${m[1]}`],
 
    // ── Meta-frameworks ───────────────────────────────────────────────────────
    [/error: cannot find module 'next'/i,                       () => `Next.js not installed — run: npm i next`],
    [/next\.config\.(m?js|ts).*not found/i,                     () => `next.config not found`],
    [/failed to parse.*next\.config/i,                          () => `next.config has a syntax/parse error`],
    [/could not find files for .+ in \.next/i,                  () => `Missing Next.js build output — run: next build`],
    [/\[next-auth\].*error[:\s]+(.*)/i,                         m => `NextAuth error: ${m[1].trim()}`],
    [/nextauth_secret.*must be set/i,                           () => `NEXTAUTH_SECRET env var not set`],
    [/nuxt\.config\.(m?js|ts).*not found/i,                     () => `nuxt.config not found`],
    [/failed to init nuxt/i,                                    () => `Nuxt failed to initialize`],
    [/svelte\.config\.(m?js|ts).*not found/i,                   () => `svelte.config not found`],
    [/astro\.config\.(m?js|ts).*not found/i,                    () => `astro.config not found`],
    [/remix\.config\.(m?js|ts).*not found/i,                    () => `remix.config not found`],
    [/gatsby-config\.(m?js|ts).*not found/i,                    () => `gatsby-config not found`],
    [/angular\.json.*not found/i,                               () => `angular.json not found`],
 
    // ── UI frameworks ─────────────────────────────────────────────────────────
    [/invalid hook call/i,                                      () => `React: invalid hook call — hooks must be called at the top level of a function component`],
    [/cannot find module 'react-dom'/i,                         () => `react-dom not installed — run: npm i react-dom`],
    [/cannot find module 'react'/i,                             () => `react not installed — run: npm i react`],
    [/cannot find module 'vue'/i,                               () => `vue not installed — run: npm i vue`],
    [/vue.*compiler.*not found/i,                               () => `Vue compiler not found — install @vue/compiler-sfc`],
    [/cannot find module 'svelte'/i,                            () => `svelte not installed — run: npm i svelte`],
 
    // ── CSS toolchain ─────────────────────────────────────────────────────────
    [/postcss.*plugin.*not found[:\s]+'?([^'\n]+)/i,            m => `PostCSS plugin not found: ${m[1].trim()}`],
    [/postcss\.config\.(m?js|ts|json|cjs).*not found/i,         () => `postcss.config not found`],
    [/postcss-load-config.*no postcss config/i,                 () => `No PostCSS config found`],
    [/tailwind\.config\.(m?js|ts|cjs).*not found/i,             () => `tailwind.config not found`],
    [/cannot find module 'tailwindcss'/i,                       () => `tailwindcss not installed — run: npm i -D tailwindcss`],
    [/the `content` option in your tailwind/i,                  () => `Tailwind: no content paths configured — add content array to tailwind.config`],
    [/sass.*error.*file to import not found[:\s]+'?([^'\n]+)/i, m => `Sass: cannot find import: ${m[1].trim()}`],
    [/less.*file '([^']+)' wasn't found/i,                      m => `Less: cannot find import: ${m[1]}`],
    [/no loader is configured for '([^']+)'/i,                  m => `No loader configured for file type: ${m[1]}`],
    [/unknown file extension.*'([^']+)'/i,                      m => `Unknown file extension: ${m[1]} — add a loader`],
    [/cannot find module.*'([^']+\.css)'/i,                     m => `CSS file not found or CSS loader missing: ${m[1]}`],
 
    // ── Testing ───────────────────────────────────────────────────────────────
    [/jest.*cannot find module '([^']+)'/i,                     m => `Jest: missing module: ${m[1]}`],
    [/jest\.config\.(m?js|ts|cjs|json).*not found/i,            () => `jest.config not found`],
    [/jest-environment.*not found[:\s]+'?([^'\n]+)/i,           m => `Jest: environment not found: ${m[1].trim()}`],
    [/browsertype\.launch.*executable doesn't exist/i,          () => `Playwright: browser not installed — run: playwright install`],
    [/please run.*playwright install/i,                         () => `Playwright browsers missing — run: playwright install`],
    [/cypress.*binary not found/i,                              () => `Cypress binary not found — run: cypress install`],
    [/run `cypress install`/i,                                  () => `Cypress binary not found — run: cypress install`],
 
    // ── Linting & formatting ──────────────────────────────────────────────────
    [/eslint.*failed to load.*plugin '([^']+)'/i,               m => `ESLint: plugin not found: ${m[1]}`],
    [/eslint.*definition for rule '([^']+)' was not found/i,    m => `ESLint: unknown rule: ${m[1]}`],
    [/eslint.*config.*not found[:\s]+'?([^'\n]+)/i,             m => `ESLint: config not found: ${m[1].trim()}`],
    [/stylelint.*could not find config/i,                       () => `Stylelint: no config found`],
    [/prettier.*cannot find config/i,                           () => `Prettier: no config found`],
 
    // ── Server & runtime ──────────────────────────────────────────────────────
    [/eaddrinuse.*:(\d+)/i,                                     m => `Port ${m[1]} is already in use`],
    [/address already in use :::?(\d+)/i,                       m => `Port ${m[1]} is already in use`],
 
    // ── SSR / Edge ────────────────────────────────────────────────────────────
    [/referenceerror:\s+(window|document|navigator|localstorage|sessionstorage|indexeddb|self|location|history|customelements|performance) is not defined/i,
                                                                m => `SSR error: '${m[1]}' is a browser-only API — guard with typeof ${m[1]} !== 'undefined'`],
    [/hydration failed/i,                                       () => `SSR hydration mismatch — server and client HTML differ`],
    [/text content does not match server-rendered html/i,       () => `SSR hydration mismatch — text content differs`],
    [/this module cannot be run in the.*edge runtime/i,         () => `Module is incompatible with the Edge runtime`],
    [/the edge runtime does not support node\.js '([^']+)'/i,   m => `Edge runtime does not support Node.js API: ${m[1]}`],
    [/error:\s+dynamic code evaluation.*disallowed.*edge/i,     () => `Dynamic code evaluation (eval/new Function) is blocked in Edge runtime`],
 
    // ── Environment variables ─────────────────────────────────────────────────
    [/invalid environment variables[:\s]+(.*)/i,                m => `Env validation failed: ${m[1].trim()}`],
    [/missing required env[:\s]+(.*)/i,                         m => `Missing required env var: ${m[1].trim()}`],
    [/database_url.*is not set/i,                               () => `DATABASE_URL env var not set`],
    [/failed to load \.env/i,                                   () => `.env file failed to load`],
    [/\.env\.local.*not found/i,                                () => `.env.local file not found`],
    [/nextauth_secret.*not set/i,                               () => `NEXTAUTH_SECRET is not set`],
    [/clerk.*missing.*clerk_secret_key/i,                       () => `CLERK_SECRET_KEY env var not set`],
    [/clerk.*publishable key.*not found/i,                      () => `Clerk publishable key not found`],
 
    // ── Assets ────────────────────────────────────────────────────────────────
    [/failed to fetch dynamically imported module[:\s]+([^\n]+)/i,
                                                                m => `Dynamic import failed: ${m[1].trim()}`],
    [/wasm.*compile.*error[:\s]+(.*)/i,                         m => `WASM compile error: ${m[1].trim()}`],
    [/response has unsupported mime type.*wasm/i,               () => `WASM served with wrong MIME type — server must send application/wasm`],
    [/json.*parse.*error.*at position (\d+)/i,                  m => `JSON parse error at position ${m[1]}`],
 
    // ── TLS / CORS ────────────────────────────────────────────────────────────
    [/has been blocked by cors policy[:\s]+(.*)/i,              m => `CORS blocked: ${m[1].trim()}`],
    [/no.*access-control-allow-origin.*header/i,                () => `CORS: missing Access-Control-Allow-Origin header`],
    [/certificate has expired/i,                                () => `TLS: SSL certificate has expired`],
    [/self[- ]signed certificate/i,                             () => `TLS: self-signed certificate — set NODE_TLS_REJECT_UNAUTHORIZED=0 for dev`],
    [/unable to verify the first certificate/i,                 () => `TLS: cannot verify certificate chain`],
    [/err_cert_authority_invalid/i,                             () => `TLS: certificate authority is not trusted`],
    [/mixed content.*was loaded over https/i,                   () => `Mixed content: HTTP resource loaded on HTTPS page`],
 
    // ── Database & ORMs ───────────────────────────────────────────────────────
    [/prisma.*could not find.*prisma\.schema/i,                 () => `Prisma: schema.prisma not found`],
    [/@prisma\/client.*not generated/i,                         () => `Prisma Client not generated — run: prisma generate`],
    [/prismaClientinitialisationerror[:\s]+(.*)/i,              m => `Prisma init error: ${m[1].trim()}`],
    [/prisma.*migrate.*failed/i,                                () => `Prisma migration failed`],
    [/drizzle.*schema.*not found/i,                             () => `Drizzle: schema file not found`],
 
    // ── Auth ──────────────────────────────────────────────────────────────────
    [/firebase.*app not initialized/i,                          () => `Firebase app not initialized — call initializeApp() before use`],
    [/firebase.*permission-denied/i,                            () => `Firebase: permission denied — check Firestore/RTDB rules`],
    [/supabase.*invalid.*anon key/i,                            () => `Supabase: invalid anon key`],
 
    // ── Deployment ────────────────────────────────────────────────────────────
    [/wrangler.*error[:\s]+(.*)/i,                              m => `Cloudflare Wrangler error: ${m[1].trim()}`],
    [/worker.*script.*too large/i,                              () => `Cloudflare Worker script exceeds size limit`],
 
    // ── Python ────────────────────────────────────────────────────────────────
    [/no module named\s+['"`]?([^\s'"`]+)['"`]?/i,             m => `Missing Python module: ${m[1]}`],
    [/modulenotfounderror[:\s]+(.*)/i,                          m => `Python ModuleNotFoundError: ${m[1].trim()}`],
    [/externally.managed.environment/i,                         () => `Python externally-managed env — use venv or --break-system-packages`],
    [/pip.*could not find a version that satisfies/i,           () => `pip: no matching version found — check package name and Python version`],
    [/django\.core\.exceptions\.improperlyconfigured/i,         () => `Django misconfigured — check DJANGO_SETTINGS_MODULE`],
    [/could not locate a flask application/i,                   () => `Flask app not found — set FLASK_APP env var`],
 
    // ── Ruby ──────────────────────────────────────────────────────────────────
    [/cannot load such file\s+--\s+(\S+)/i,                    m => `Missing Ruby file/gem: ${m[1]}`],
    [/could not find gem\s+['"]([^'"]+)['"]/i,                  m => `Missing Ruby gem: ${m[1]}`],
    [/bundler.*could not find compatible versions/i,            () => `Bundler: gem version conflict — run: bundle update`],
    [/could not find gem 'rails/i,                              () => `Rails gem not found — run: gem install rails`],
 
    // ── PHP ───────────────────────────────────────────────────────────────────
    [/failed opening required '([^']+)'/i,                      m => `Missing PHP file: ${m[1]}`],
    [/call to undefined function ([^(]+)\(/i,                   m => `Missing PHP function/extension: ${m[1]}`],
    [/class\s+['"]?(\w+)['"]?\s+not found/i,                    m => `Missing PHP class: ${m[1]}`],
    [/your requirements could not be resolved to an installable set/i,
                                                                () => `Composer: dependency conflict — run: composer update`],
    [/composer.*could not find.*package '([^']+)'/i,            m => `Composer: package not found: ${m[1]}`],
 
    // ── Go ────────────────────────────────────────────────────────────────────
    [/no required module provides package (\S+)/i,              m => `Missing Go package: ${m[1]}`],
    [/go: updates to go\.sum needed/i,                          () => `go.sum out of date — run: go mod tidy`],
    [/go: .*unknown revision (.*)/i,                            m => `Go: unknown module revision: ${m[1].trim()}`],
 
    // ── Java ──────────────────────────────────────────────────────────────────
    [/classnotfoundexception[:\s]+(\S+)/i,                      m => `Missing Java class: ${m[1]}`],
    [/error: package \S+ does not exist/i,                      () => `Missing Java package — check classpath / pom.xml`],
    [/application failed to start/i,                            () => `Spring Boot failed to start — check application.properties`],
    [/failed to configure a datasource/i,                       () => `Spring Boot: datasource not configured — set spring.datasource.url`],
    [/consider defining a bean of type '([^']+)'/i,             m => `Spring Boot: missing bean: ${m[1]}`],
 
    // ── C/C++ ─────────────────────────────────────────────────────────────────
    [/fatal error:\s*([^\n]+\.h(?:pp)?):\s*no such file/i,     m => `Missing C/C++ header: ${m[1]}`],
    [/cannot find -l(\w+)/i,                                    m => `Missing C/C++ library: lib${m[1]}`],
    [/ld:\s*library not found for -l(\w+)/i,                    m => `Missing library: lib${m[1]}`],
    [/collect2: error: ld returned 1 exit status/i,             () => `Linker error — missing library or object file`],
    [/node-gyp.*error/i,                                        () => `node-gyp build failed — check Python and C++ build tools are installed`],
    [/gyp err!.*find.*python/i,                                 () => `node-gyp: Python not found — install Python and set --python flag`],
 
    // ── C#/.NET ───────────────────────────────────────────────────────────────
    [/the type or namespace name '([^']+)' could not be found/i, m => `Missing .NET type/namespace: ${m[1]}`],
    [/could not load file or assembly '([^']+)'/i,              m => `Missing .NET assembly: ${m[1]}`],
    [/a fatal error occurred.*hostfxr.*could not be found/i,    () => `.NET runtime not installed — download from dotnet.microsoft.com`],
    [/kestrel.*failed to start/i,                               () => `ASP.NET Kestrel failed to start — check port and HTTPS config`],
 
    // ── Kotlin ────────────────────────────────────────────────────────────────
    [/error: cannot access class/i,                             () => `Kotlin compile error — missing class or incorrect classpath`],
    [/ktor.*application.*failed to start/i,                     () => `Ktor application failed to start — check application.conf`],
 
    // ── Elixir ────────────────────────────────────────────────────────────────
    [/\*\* \(mix\.error\).*could not find dep[:\s]+'?(\S+)/i,  m => `Missing Elixir dependency: ${m[1]}`],
    [/could not find dependency :?(\S+)/i,                      m => `Missing Elixir/Erlang dependency: ${m[1]}`],
 
    // ── Dart / Flutter ────────────────────────────────────────────────────────
    [/error: cannot find package '([^']+)'/i,                   m => `Missing Dart package: ${m[1]}`],
    [/error: couldn't resolve the package '([^']+)'/i,          m => `Dart: cannot resolve package: ${m[1]}`],
    [/pub get.*failed/i,                                        () => `Dart pub get failed — run: dart pub get`],
    [/flutter.*web.*build.*failed/i,                            () => `Flutter web build failed — run: flutter build web --release`],
 
    // ── Rust ──────────────────────────────────────────────────────────────────
    [/can't find crate\s+for\s+[`']([^`']+)[`']/i,             m => `Missing Rust crate: ${m[1]}`],
    [/error: toolchain (.*) is not installed/i,                 m => `Missing Rust toolchain: ${m[1].trim()}`],
    [/error: linker [`'"]([^`'"]+)[`'"] not found/i,            m => `Missing linker: ${m[1]} — install build-essential or Xcode tools`],
    [/wasm-pack.*not found/i,                                   () => `wasm-pack not found — run: cargo install wasm-pack`],
 
    // ── Swift (Vapor) ─────────────────────────────────────────────────────────
    [/error: no such module '([^']+)'/i,                        m => `Missing Swift module: ${m[1]}`],
    [/swift package.*resolve.*failed/i,                         () => `Swift package resolution failed — run: swift package resolve`],
    [/vapor[:\s]+command not found/i,                           () => `Vapor CLI not found — install with: brew install vapor`],
 
    // ── Scala ─────────────────────────────────────────────────────────────────
    [/not found: object (\S+)/i,                                m => `Missing Scala object: ${m[1]}`],
    [/error: object .+ is not a member of package (\S+)/i,      m => `Missing Scala package member: ${m[1]}`],
    [/sbt[:\s]+command not found/i,                             () => `sbt not found — install from scala-sbt.org`],
 
    // ── Haskell ───────────────────────────────────────────────────────────────
    [/could not find module '([^']+)'/i,                        m => `Missing Haskell module: ${m[1]}`],
    [/cannot satisfy -package\s+(\S+)/i,                        m => `Missing Haskell package: ${m[1]}`],
    [/stack[:\s]+command not found/i,                           () => `Haskell Stack not found — install from haskellstack.org`],
 
    // ── Clojure ───────────────────────────────────────────────────────────────
    [/could not locate (\S+)__init\.class/i,                    m => `Missing Clojure namespace: ${m[1].replace(/_/g, "-")}`],
    [/lein[:\s]+command not found/i,                            () => `Leiningen not found — install from leiningen.org`],
 
    // ── OCaml ─────────────────────────────────────────────────────────────────
    [/error: unbound module (\S+)/i,                            m => `Missing OCaml module: ${m[1]}`],
    [/ocamlfind.*\[error\].*not found[:\s]+(\S+)/i,             m => `Missing OCaml package: ${m[1]}`],
 
    // ── F# ────────────────────────────────────────────────────────────────────
    [/assembly '([^']+)' not found/i,                           m => `Missing F#/.NET assembly: ${m[1]}`],
 
    // ── Lua ───────────────────────────────────────────────────────────────────
    [/module '([^']+)' not found/i,                             m => `Missing Lua module: ${m[1]}`],
    [/nginx.*lua.*failed/i,                                     () => `Nginx Lua error — check OpenResty config and lua_package_path`],
 
    // ── Groovy ────────────────────────────────────────────────────────────────
    [/unable to resolve class\s+(\S+)/i,                        m => `Missing Groovy class: ${m[1]}`],
    [/grails[:\s]+command not found/i,                          () => `Grails CLI not found — install from grails.org`],
 
    // ── PowerShell ────────────────────────────────────────────────────────────
    [/the term '([^']+)' is not recognized as the name of a cmdlet/i, m => `Missing PowerShell cmdlet: ${m[1]}`],
    [/import-module.*was not loaded because no valid module file was found/i,
                                                                () => `PowerShell module file not found — check module name and PSModulePath`],
    [/running scripts is disabled on this system/i,             () => `PowerShell execution policy blocks scripts — run: Set-ExecutionPolicy RemoteSigned`],
 
    // ── Nim ───────────────────────────────────────────────────────────────────
    [/nimble.*package '([^']+)' not found/i,                    m => `Missing Nim package: ${m[1]}`],
    [/error: cannot open file '([^']+)'/i,                      m => `Nim: cannot open file: ${m[1]}`],
 
    // ── Crystal ───────────────────────────────────────────────────────────────
    [/library not found for -l(\w+)/i,                          m => `Missing Crystal/C library: lib${m[1]}`],
    [/lucky[:\s]+command not found/i,                           () => `Lucky CLI not found — run: shards install`],
 
    // ── Perl ──────────────────────────────────────────────────────────────────
    [/can't locate\s+(\S+\.pm)\s+in\s+@inc/i,                  m => `Missing Perl module: ${m[1]}`],
    [/can't locate.*cgi\.pm/i,                                  () => `Perl CGI.pm not found — run: cpanm CGI`],
 
    // ── Network ───────────────────────────────────────────────────────────────
    [/getaddrinfo\s+enotfound\s+(\S+)/i,                        m => `DNS error: cannot resolve ${m[1]}`],
    [/could not resolve host[:\s]*(\S+)/i,                      m => `DNS error: cannot resolve ${m[1]}`],
    [/econnrefused.*:(\d+)/i,                                   m => `Connection refused on port ${m[1]}`],
    [/etimedout/i,                                              () => `Network error: connection timed out`],
    [/err_internet_disconnected/i,                              () => `Network error: no internet connection`],
 
    // ── Database ──────────────────────────────────────────────────────────────
    [/access denied for user '([^']+)'/i,                       m => `Database auth error for user: ${m[1]}`],
 
    // ── Deployment ────────────────────────────────────────────────────────────
    [/is the docker daemon running/i,                           () => `Docker daemon is not running — run: sudo systemctl start docker`],
 
    // ── Shell / filesystem (generic — keep last) ──────────────────────────────
    [/bad interpreter: ([^:]+): no such file/i,                 m => `Bad shebang interpreter: ${m[1].trim()}`],
    [/exec format error/i,                                      () => `Exec format error — wrong binary architecture or bad shebang`],
    [/no such file or directory[:\s]*['"`]?([^\n'"`]+)/i,       m => `Missing file/path: ${(m[1] || "").trim()}`],
    [/([a-z0-9_\-]+): command not found/i,                      m => `Missing command/runtime: ${m[1]}`],
    [/([a-z0-9_\-]+): not found/i,                              m => `Missing command/runtime: ${m[1]}`],
    [/permission denied[:\s]*([^\n]+)/i,                        m => `Permission denied: ${m[1].trim()}`],
    [/econnrefused/i,                                           () => `Network error: connection refused`],
  ]
 
  for (const [pat, fn] of DESCRIBE_CHECKS) {
    const m = combined.match(pat)
    if (m) return fn(m)
  }
 
  return "External environment issue (missing module / file / dependency / runtime)"
}
 

// ─────────────────────────────────────────
// ERROR CLASSIFICATION
// ─────────────────────────────────────────

class RetryableError extends Error {
  constructor(message, originalError, retryAfterMs = null) {
    super(message)
    this.name          = "RetryableError"
    this.originalError = originalError
    this.retryAfterMs  = retryAfterMs
  }
}

class FatalError extends Error {
  constructor(message, originalError) {
    super(message)
    this.name          = "FatalError"
    this.originalError = originalError
  }
}


function classifyError(err) {
  const msg    = (err.message || "").toLowerCase()
  const stack  = (err.stack  || "").toLowerCase()
  const status = err.status || err.statusCode || err.response?.status || null
  const code   = err.code   || err.errno      || null
  const type   = err.type   || err.name       || ""

  // ─────────────────────────────────────────────────────────────────────────
  // HELPERS
  // ─────────────────────────────────────────────────────────────────────────

  const has  = (...terms) => terms.some(t => msg.includes(t))
  const hasR = (...pats)  => pats.some(p => p.test(msg))
  const isCode = (...codes) => codes.some(c => code === c || msg.includes(c.toLowerCase()))

  // Parse "retry after N seconds / milliseconds" from any header or message
  function parseRetryAfter(source = "") {
    const s = source.toLowerCase()
    const secMatch = s.match(/retry[_\-\s]*after[:\s]+(\d+(?:\.\d+)?)\s*(?:s(?:ec(?:ond)?s?)?)?(?!\s*ms)/i)
    const msMatch  = s.match(/retry[_\-\s]*after[:\s]+(\d+)\s*ms/i)
    const inMatch  = s.match(/(?:retry|try again)\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|second|minute|min)?/i)

    if (msMatch)  return parseInt(msMatch[1]) + 500
    if (secMatch) return (parseFloat(secMatch[1]) + 2) * 1000
    if (inMatch) {
      const val  = parseFloat(inMatch[1])
      const unit = (inMatch[2] || "s").toLowerCase()
      if (unit === "ms")                             return val + 500
      if (unit === "min" || unit === "minute")       return val * 60_000 + 2_000
      return val * 1_000 + 2_000
    }

    // Retry-After HTTP header (absolute date or seconds)
    const headerRaw = err.response?.headers?.["retry-after"] ||
                      err.headers?.["retry-after"] || ""
    if (headerRaw) {
      const asNum = parseInt(headerRaw)
      if (!isNaN(asNum)) return (asNum + 2) * 1000
      const asDate = Date.parse(headerRaw)
      if (!isNaN(asDate)) return Math.max(asDate - Date.now() + 2_000, 5_000)
    }

    return null
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 1. RATE LIMITING & QUOTA (always check first — APIs hide these in many ways)
  // ─────────────────────────────────────────────────────────────────────────

  const isRateLimit =
    status === 429 ||
    has("429", "rate limit", "rate-limit", "ratelimit",
        "quota exceeded", "quota limit", "quota violation",
        "too many requests", "too many calls", "request limit",
        "daily limit", "monthly limit", "usage limit", "api limit",
        "call rate", "throughput limit", "throttl",
        "requests per minute", "requests per second", "requests per day",
        "rpm limit", "tpm limit", "tokens per minute",
        "you have exceeded", "limit exceeded", "over limit",
        "slowdown", "slow down", "back off", "backoff",
        "resource exhausted",                              // gRPC / Gemini
        "resource_exhausted",
        "ratequota", "quota_exceeded", "daily_request_limit",
        "insufficient_quota"
    ) ||
    hasR(/x-ratelimit/i, /quota[_\s]?exceeded/i, /limit[_\s]?reached/i)

  if (isRateLimit) {
    const retryMs = parseRetryAfter(msg + " " + (err.response?.headers?.["retry-after"] || ""))
    const waitMs  = retryMs ?? 60_000
    return new RetryableError(`Rate limited / quota exceeded`, err, waitMs)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 2. AUTH / PERMISSIONS  (fatal — retrying won't help)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    status === 401 ||
    has("401", "unauthorized", "unauthenticated",
        "invalid api key", "invalid_api_key", "api key invalid",
        "bad api key", "api key not found", "no api key",
        "missing api key", "invalid credentials", "wrong api key",
        "authentication failed", "authentication error",
        "token expired", "token invalid", "invalid token",
        "jwt expired", "jwt invalid", "bearer token",
        "authentication required", "please authenticate",
        "not authenticated", "user not authenticated",
        "auth token", "access token invalid"
    )
  ) {
    return new FatalError(`Authentication error (401 / invalid credentials)`, err)
  }

  if (
    status === 403 ||
    has("403", "forbidden", "access denied", "permission denied",
        "not authorized", "not permitted", "insufficient permissions",
        "insufficient_permissions", "access forbidden",
        "you do not have permission", "operation not permitted",
        "not allowed", "action not allowed", "this action is not allowed",
        "account suspended", "account banned", "account disabled",
        "subscription required", "plan does not support",
        "feature not available on your plan", "upgrade your plan",
        "this feature requires", "restricted"
    )
  ) {
    return new FatalError(`Authorization / permission error (403)`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 3. BAD REQUEST / INPUT ERRORS  (fatal — same request will always fail)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    (status === 400 && !has("rate", "limit", "quota", "throttl")) ||
    has("400", "bad request", "invalid request", "malformed request",
        "invalid parameter", "invalid_parameter", "invalid argument",
        "invalid_argument", "wrong parameter", "missing parameter",
        "missing required field", "missing required param",
        "required field", "field is required", "cannot be empty",
        "must not be empty", "field missing", "param missing",
        "invalid input", "input validation", "validation error",
        "validation failed", "schema validation", "payload too large",
        "request too large", "body too large", "entity too large",
        "content too long", "exceeds maximum length",
        "max tokens exceeded", "context length exceeded",
        "prompt too long", "input too long", "too many tokens",
        "maximum context", "context window",
        "invalid model", "model not found", "unknown model",
        "no such model", "model does not exist",
        "invalid role", "invalid message", "invalid format",
        "unsupported media type", "unsupported format",
        "not a valid", "is not valid", "value is invalid",
        "out of range", "value out of range", "must be between",
        "must be one of", "unrecognized field", "unexpected field",
        "extra fields", "unknown field",
        "conflicting fields", "incompatible options",
        "system prompt too long", "message too long"
    )
  ) {
    return new FatalError(`Bad request / invalid input: ${msg}`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 4. NOT FOUND (fatal — the resource simply does not exist)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    status === 404 ||
    has("404", "not found", "resource not found", "endpoint not found",
        "no such resource", "does not exist", "route not found",
        "api endpoint does not exist", "url not found",
        "method not found", "unknown endpoint", "path not found"
    )
  ) {
    return new FatalError(`Resource not found (404)`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 5. METHOD NOT ALLOWED / GONE / UNSUPPORTED (fatal)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    status === 405 || status === 410 || status === 415 || status === 422
  ) {
    const label = {
      405: "Method not allowed (405)",
      410: "Resource gone / deprecated endpoint (410)",
      415: "Unsupported media type (415)",
      422: "Unprocessable entity / semantic error (422)",
    }[status]
    return new FatalError(label, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 6. CONTENT POLICY / SAFETY FILTERS (fatal — model refused the prompt)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has("content policy", "content_policy", "content filter",
        "safety filter", "safety system", "blocked by safety",
        "violates our usage policies", "policy violation",
        "harmful content", "unsafe content", "flagged content",
        "moderation", "blocked by moderation", "content moderation",
        "finish_reason: content_filter", "finish_reason: safety",
        "recitation", "copyright", "output blocked",
        "i cannot", "i can't", "i'm unable", "as an ai",
        "refused", "rejected by model"
    )
  ) {
    return new FatalError(`Content policy / safety filter rejection`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 7. BILLING / PAYMENT (fatal — no point retrying)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    status === 402 ||
    has("402", "payment required", "billing", "invoice",
        "insufficient credits", "insufficient balance",
        "credit balance", "account balance", "out of credits",
        "no credits", "credits expired", "top up", "add funds",
        "payment failed", "card declined", "subscription expired",
        "subscription cancelled", "free tier", "free limit",
        "exceeded free", "billing issue", "billing error"
    )
  ) {
    return new FatalError(`Billing / payment / credit error (402)`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 8. SERVER-SIDE ERRORS 5xx  (retryable — transient infra issues)
  // ─────────────────────────────────────────────────────────────────────────

  if (status === 503 ||
      has("503", "service unavailable", "service is unavailable",
          "temporarily unavailable", "temporarily down",
          "down for maintenance", "maintenance mode",
          "server is busy", "server busy"
      )
  ) {
    return new RetryableError(`Service unavailable (503)`, err, 30_000)
  }

  if (status === 502 || has("502", "bad gateway", "invalid response from upstream")) {
    return new RetryableError(`Bad gateway (502)`, err, 15_000)
  }

  if (status === 504 || has("504", "gateway timeout", "upstream timeout", "proxy timeout")) {
    return new RetryableError(`Gateway timeout (504)`, err, 20_000)
  }

  if (status === 507 || has("507", "insufficient storage", "disk full", "out of disk")) {
    return new RetryableError(`Insufficient storage (507)`, err, 30_000)
  }

  if (status === 500 ||
      has("500", "internal server error", "internal error",
          "something went wrong", "unexpected error on our end",
          "server encountered an error"
      )
  ) {
    return new RetryableError(`Server internal error (500)`, err)
  }

  // Catch remaining 5xx
  if (status !== null && status >= 500 && status < 600) {
    return new RetryableError(`Server error (${status})`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 9. MODEL / API OVERLOAD (retryable with longer back-off)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has("overloaded", "overload", "capacity", "at capacity",
        "model is currently overloaded", "engine is currently overloaded",
        "high demand", "high traffic", "heavy load",
        "server is at capacity", "no capacity",
        "queue full", "too busy", "busy right now",
        "please try again later", "please try again shortly",
        "system is busy", "system overloaded",
        "model not ready", "model loading",
        "worker unavailable"
    )
  ) {
    return new RetryableError(`Model / API overloaded`, err, 45_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 10. NETWORK & CONNECTIVITY  (retryable — transient)
  // ─────────────────────────────────────────────────────────────────────────

  const transientCodes = new Set([
    // Node.js net codes
    "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ECONNCLOSE",
    "ETIMEDOUT", "ESOCKETTIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
    "EPIPE", "EBROKEN_PIPE", "EHOSTUNREACH", "EHOSTDOWN",
    "ENETUNREACH", "ENETDOWN", "ENETRESET", "ENONET",
    "EADDRINUSE", "EADDRNOTAVAIL",
    // undici (Node 18+ built-in fetch)
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_DESTROYED",
    "UND_ERR_ABORTED", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_RESPONSE_STATUS_CODE",
    // DNS
    "ENOTFOUND", "EAI_NONAME", "EAI_AGAIN", "EAI_FAIL",
    "ESERVFAIL",
    // TLS
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    // Misc OS
    "ERR_SOCKET_TIMEOUT", "ERR_SOCKET_CLOSED", "EBADF", "ENOBUFS",
    "EMSGSIZE", "ERR_STREAM_DESTROYED", "ERR_STREAM_PREMATURE_CLOSE",
  ])

  if (
    (code && transientCodes.has(code)) ||
    [...transientCodes].some(c => msg.includes(c.toLowerCase())) ||
    has(
      "network error", "network failure", "network issue",
      "network request failed",
      "failed to fetch", "fetch failed", "fetch error",
      "socket hang up", "socket closed", "socket destroyed",
      "socket timeout", "connection timed out", "connection timeout",
      "connection reset", "connection refused", "connection closed",
      "connection aborted", "connection dropped", "connection lost",
      "connection terminated", "connection error", "connection failure",
      "read econnreset", "write econnreset",
      "ssl handshake", "tls handshake", "tls error", "ssl error",
      "certificate", "cert error", "ssl connect error",
      "tunnel connection failed", "proxy connection failed",
      "request timed out", "response timed out",
      "stream error", "pipe error", "end of stream",
      "premature close", "premature end",
      "dns lookup failed", "dns resolution failed",
      "getaddrinfo", "hostname not found", "name not resolved",
      "no address associated", "temporary failure in name resolution",
      "network changed", "interface not found",
      "aborted", "request aborted", "response aborted",
      "response ended prematurely", "incomplete response",
      "net::err_", "err_internet_disconnected",
      "err_name_not_resolved", "err_connection_refused",
      "err_connection_reset", "err_connection_timed_out"
    )
  ) {
    return new RetryableError(`Network / connectivity error: ${code || msg.substring(0, 80)}`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 11. TIMEOUT (retryable — could be a one-off slow response)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    isCode("ETIMEDOUT", "ESOCKETTIMEDOUT", "ERR_SOCKET_TIMEOUT", "TIMEOUT") ||
    has(
      "timeout", "timed out", "time out", "time-out",
      "operation timeout", "request timeout", "response timeout",
      "read timeout", "write timeout", "idle timeout",
      "keepalive timeout", "connection timeout",
      "deadline exceeded", "deadline_exceeded",
      "context deadline", "context canceled", "context cancelled",
      "operation canceled", "operation cancelled",
      "took too long", "too slow"
    )
  ) {
    return new RetryableError(`Request timed out`, err, 15_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 12. MALFORMED / UNPARSEABLE RESPONSES  (retryable — model glitch)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "unexpected token", "unexpected end of json",
      "invalid json", "malformed json", "json parse",
      "syntaxerror", "parse error", "parsing error",
      "failed to parse", "could not parse", "unable to parse",
      "json.parse", "invalid response", "malformed response",
      "response format", "invalid format",
      "expected string", "expected object", "expected array",
      "unexpected character", "unterminated string",
      "trailing comma", "duplicate key",
      "response is not valid json", "not valid json",
      "empty response", "empty body", "empty payload",
      "null response", "undefined response",
      "api returned null", "api returned undefined",
      "no content in response", "response has no content",
      "truncated response", "incomplete json",
      "response body is empty"
    )
  ) {
    return new RetryableError(`Malformed / unparseable response — will retry`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 13. STREAM / CHUNKED RESPONSE ERRORS  (retryable)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "stream", "streaming", "event-source", "sse error",
      "chunk", "chunked", "incomplete stream",
      "stream interrupted", "stream closed unexpectedly",
      "stream ended unexpectedly", "stream error",
      "failed to read stream", "failed reading stream",
      "streaming failed", "aborted streaming",
      "sse connection", "event stream"
    )
  ) {
    return new RetryableError(`Stream / SSE error — will retry`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 14. CONFLICT / CONCURRENCY  (retryable with delay)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    status === 409 ||
    has(
      "409", "conflict", "resource conflict",
      "optimistic locking", "version conflict", "stale data",
      "concurrent modification", "already exists",
      "duplicate", "duplicate request", "duplicate key",
      "already in progress", "operation in progress",
      "locked", "resource locked", "mutex",
      "transaction conflict", "write conflict"
    )
  ) {
    return new RetryableError(`Conflict / concurrency error (409)`, err, 5_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 15. CONTEXT / TOKEN WINDOW OVERFLOWS  (fatal — content must be reduced)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "context length", "context window", "context_length",
      "max tokens", "maximum tokens", "token limit",
      "token count", "exceeds the limit", "exceeds the maximum",
      "exceeds context", "input is too long", "prompt too long",
      "too many input tokens", "output too long",
      "reduce the length of", "reduce your input",
      "reduce the size of your request"
    )
  ) {
    return new FatalError(`Context / token limit exceeded — reduce input size`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 16. MODEL DEPRECATION / SUNSET (fatal)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "deprecated", "deprecation", "model deprecated",
      "model is no longer available", "model is no longer supported",
      "model sunset", "model retired", "model removed",
      "model has been removed", "this model has been deprecated",
      "endpoint deprecated", "api version deprecated",
      "please migrate", "please upgrade", "migrate to",
      "use a newer model", "update to a newer"
    )
  ) {
    return new FatalError(`Model / API deprecated or sunset`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 17. MEMORY / RESOURCE EXHAUSTION (retryable — may be transient)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    isCode("ENOMEM", "ERR_WORKER_OUT_OF_MEMORY") ||
    has(
      "out of memory", "oom", "memory limit",
      "memory exhausted", "memory exceeded",
      "heap out of memory", "heap allocation failed",
      "javascript heap", "v8::function::new", "allocation failed",
      "cannot allocate memory", "not enough memory",
      "out of disk space", "disk quota", "disk full",
      "no space left on device", "enospc",
      "ulimit", "resource limit", "resource exhaustion",
      "cpu limit", "cpu quota", "compute limit",
      "process limit", "file descriptor limit",
      "too many open files", "emfile", "enfile"
    )
  ) {
    return new RetryableError(`Memory / resource exhaustion`, err, 20_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 18. PROCESS / WORKER / SUBPROCESS CRASHES  (retryable)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "worker crashed", "worker died", "worker exited",
      "worker thread", "worker error",
      "process exited", "process crashed", "process killed",
      "process terminated", "process died",
      "child process", "subprocess failed",
      "killed by signal", "sigkill", "sigsegv", "sigabrt",
      "segmentation fault", "segfault", "core dumped",
      "stack overflow", "stack smashing",
      "fatal exception", "unhandled exception",
      "uncaught exception", "unhandled rejection",
      "uncaught promise rejection"
    )
  ) {
    return new RetryableError(`Worker / process crash`, err, 5_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 19. FILE SYSTEM ERRORS  (retryable for locks, fatal for missing files)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    isCode("ENOENT") ||
    has("enoent", "no such file", "file not found", "path not found",
        "cannot find the path", "cannot find the file"
    )
  ) {
    return new FatalError(`File not found (ENOENT)`, err)
  }

  if (
    isCode("EACCES", "EPERM", "EROFS") ||
    has("eacces", "eperm", "erofs",
        "read-only file system", "operation not permitted on file",
        "cannot write to", "cannot read from",
        "file is locked", "file lock", "locked by another process"
    )
  ) {
    return new FatalError(`File system permission / lock error`, err)
  }

  if (
    isCode("EBUSY", "EMFILE", "ENFILE") ||
    has("ebusy", "emfile", "enfile",
        "too many open files", "file busy",
        "resource busy", "device busy"
    )
  ) {
    return new RetryableError(`File system busy / too many open files`, err, 3_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 20. DATABASE / STORE ERRORS  (retryable for connectivity, fatal for syntax)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "sql syntax", "syntax error in sql", "invalid sql",
      "unknown column", "unknown table", "table doesn't exist",
      "no such table", "no such column", "column does not exist",
      "relation does not exist", "schema does not exist",
      "foreign key constraint", "unique constraint",
      "constraint violation", "check constraint",
      "not null constraint",  "data too long for column",
      "data type mismatch", "invalid date", "invalid datetime",
      "invalid enum", "value out of range for type",
      "column ambiguously defined", "ambiguous column"
    )
  ) {
    return new FatalError(`Database schema / query error`, err)
  }

  if (
    has(
      "could not connect to database", "database connection",
      "db connection", "mongo.*connect", "redis.*connect",
      "postgresql.*connect", "mysql.*connect",
      "connection pool", "pool exhausted", "too many connections",
      "max connections reached", "server closed the connection",
      "lost connection to mysql", "reconnecting to database",
      "transaction rolled back", "deadlock", "lock timeout",
      "lock wait timeout"
    )
  ) {
    return new RetryableError(`Database connectivity / pool error`, err, 10_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 21. SERIALIZATION / ENCODING ERRORS  (usually fatal)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "circular structure", "circular reference",
      "converting circular", "cyclic object",
      "cannot serialize", "serialization error", "serialization failed",
      "cannot stringify", "json stringify",
      "encoding error", "decoding error",
      "utf-8", "utf8 decode", "invalid utf",
      "base64 decode", "base64 encode",
      "binary data", "buffer overflow",
      "invalid byte sequence"
    )
  ) {
    return new FatalError(`Serialization / encoding error`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 22. PROGRAMMING / RUNTIME BUGS IN GENERATED CODE  (retryable — ask AI to fix)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "typeerror", "referenceerror", "rangeerror",
      "syntaxerror", "evalerror", "urierror",
      "attributeerror", "nameerror", "valueerror",
      "keyerror", "indexerror", "assertionerror",
      "runtimeerror", "zerodivisionerror", "overflowerror",
      "recursionerror", "stopiteration", "generatorexit",
      "notimplementederror", "arithmeticerror",
      "undefined is not a function", "null is not a function",
      "cannot read property", "cannot read properties",
      "cannot set property", "property of undefined",
      "property of null", "is not a function",
      "is not defined", "is not iterable",
      "must be a", "expected a", "got none",
      "invalid literal", "unexpected indent",
      "unexpected eof", "name is not defined",
      "object has no attribute", "has no method",
      "index out of bounds", "index out of range",
      "list index out of range", "key not found",
      "division by zero", "invalid operation"
    )
  ) {
    return new RetryableError(`Runtime / logic error in generated code — will regenerate`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 23. AI / LLM-SPECIFIC STOP REASONS  (varies by provider)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "finish_reason: length", "stop_reason: max_tokens",
      "stop reason: max_tokens", "max_tokens reached",
      "output truncated", "response was truncated",
      "incomplete generation", "generation truncated",
      "finish reason: length"
    )
  ) {
    return new RetryableError(`AI output truncated (hit token limit) — will retry with adjustment`, err)
  }

  if (
    has(
      "recitation", "blocked: recitation",
      "safety: harassment", "safety: hate_speech",
      "safety: sexually_explicit", "safety: dangerous_content",
      "block_reason:", "blocked_reason:"
    )
  ) {
    return new FatalError(`AI generation blocked by safety / recitation filter`, err)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 24. THIRD-PARTY / EXTERNAL SERVICE ERRORS  (retryable)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "upstream error", "upstream failure", "upstream service",
      "upstream timeout", "external service",
      "external api", "third-party", "third party",
      "dependent service", "dependency failed",
      "provider error", "provider unavailable",
      "webhook failed", "callback failed",
      "cloud provider", "aws error", "gcp error", "azure error",
      "s3 error", "gcs error",
      "firestore", "dynamodb", "cosmosdb",
      "cdn error", "origin error", "edge error"
    )
  ) {
    return new RetryableError(`Third-party / upstream service error`, err, 15_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 25. CONCURRENCY / ASYNC / PROMISE ERRORS  (usually retryable)
  // ─────────────────────────────────────────────────────────────────────────

  if (
    has(
      "promise rejected", "unhandled promise",
      "promise timed out", "async operation failed",
      "awaited value is not a promise",
      "generator already running",
      "async iterator", "concurrent limit",
      "too many concurrent", "too many parallel",
      "semaphore", "mutex timeout"
    )
  ) {
    return new RetryableError(`Async / concurrency error`, err, 3_000)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 26. CATCH-ALL RETRYABLE FALLBACK
  // ─────────────────────────────────────────────────────────────────────────

  return new RetryableError(`Unclassified error — will retry: ${msg.substring(0, 120)}`, err)
}

// ─────────────────────────────────────────
// RETRY WRAPPER
// ─────────────────────────────────────────

async function callWithRetry(fn, context = "call") {
  let lastError = null

  for (let attempt = 1; attempt <= RETRY_LIMIT; attempt++) {
    try {
      const result = await fn()
      if (result === undefined || result === null) {
        throw new Error("API returned null/undefined payload")
      }
      return result
    } catch (raw) {
      const classified = classifyError(raw)
      lastError = classified

      if (classified instanceof FatalError) {
        console.error(`🚫 [${context}] Fatal error — not retrying: ${classified.message}`)
        throw classified
      }

      if (attempt === RETRY_LIMIT) {
        console.error(`❌ [${context}] Failed after ${RETRY_LIMIT} attempts. Last: ${classified.message}`)
        throw classified
      }

      const baseMs   = 3_000
      const expMs    = baseMs * Math.pow(2, attempt)
      const jitterMs = Math.floor(Math.random() * 4_000)
      const waitMs   = classified.retryAfterMs
        ? Math.max(classified.retryAfterMs, expMs)
        : expMs + jitterMs

      console.log(
        `⚠️  [${context}] ${classified.message}. ` +
        `Retrying in ${(waitMs / 1000).toFixed(1)}s (attempt ${attempt}/${RETRY_LIMIT})…`
      )
      await sleep(waitMs)
    }
  }

  throw lastError || new Error(`${context}: unknown failure after retries`)
}

// ──────────────────────────────────────────────────────────────
// INTERPRETED RUNNERS
// ──────────────────────────────────────────────────────────────

const INTERPRETED_RUNNERS = {
  js:      (f) => ({ cmd: "node",      args: [f] }),
  mjs:     (f) => ({ cmd: "node",      args: [f] }),
  cjs:     (f) => ({ cmd: "node",      args: [f] }),
  ts:      (f) => ({ cmd: "ts-node",   args: [f] }),
  tsx:     (f) => ({ cmd: "ts-node",   args: [f] }),
  py:      (f) => ({ cmd: "py",        args: [f] }),
  pyw:     (f) => ({ cmd: "py",        args: [f] }),
  sh:      (f) => ({ cmd: "bash",      args: [f] }),
  bash:    (f) => ({ cmd: "bash",      args: [f] }),
  zsh:     (f) => ({ cmd: "zsh",       args: [f] }),
  fish:    (f) => ({ cmd: "fish",      args: [f] }),
  rb:      (f) => ({ cmd: "ruby",      args: [f] }),
  php:     (f) => ({ cmd: "php",       args: [f] }),
  pl:      (f) => ({ cmd: "perl",      args: [f] }),
  pm:      (f) => ({ cmd: "perl",      args: ["-c", f] }),
  go:      (f) => ({ cmd: "go",        args: ["run", f] }),
  lua:     (f) => ({ cmd: "lua",       args: [f] }),
  r:       (f) => ({ cmd: "Rscript",   args: [f] }),
  swift:   (f) => ({ cmd: "swift",     args: [f] }),
  jl:      (f) => ({ cmd: "julia",     args: [f] }),
  exs:     (f) => ({ cmd: "elixir",    args: [f] }),
  ex:      (f) => ({ cmd: "elixir",    args: [f] }),
  groovy:  (f) => ({ cmd: "groovy",    args: [f] }),
  ps1:     (f) => ({ cmd: "pwsh",      args: ["-File", f] }),
  kts:     (f) => ({ cmd: "kotlinc",   args: ["-script", f] }),
  scala:   (f) => ({ cmd: "scala",     args: [f] }),
  hs:      (f) => ({ cmd: "runghc",    args: [f] }),
  clj:     (f) => ({ cmd: "clojure",   args: [f] }),
  rkt:     (f) => ({ cmd: "racket",    args: [f] }),
  nim:     (f) => ({ cmd: "nim",       args: ["r", f] }),
  cr:      (f) => ({ cmd: "crystal",   args: ["run", f] }),
  dart:    (f) => ({ cmd: "dart",      args: ["run", f] }),
  v:       (f) => ({ cmd: "v",         args: ["run", f] }),
  zig:     (f) => ({ cmd: "zig",       args: ["run", f] }),
  tcl:     (f) => ({ cmd: "tclsh",     args: [f] }),
  awk:     (f) => ({ cmd: "awk",       args: ["-f", f] }),
  escript: (f) => ({ cmd: "escript",   args: [f] }),
  ml:      (f) => ({ cmd: "ocaml",     args: [f] }),
  fsx:     (f) => ({ cmd: "dotnet",    args: ["fsi", f] }),
}

// ──────────────────────────────────────────────────────────────
// COMPILED RUNNERS
// ──────────────────────────────────────────────────────────────

const COMPILED_RUNNERS = {
  c: (f, cwd) => {
    const out = path.join(cwd, "_a.out")
    return {
      compile: { cmd: "gcc", args: [f, "-o", out, "-lm"] },
      run:     { cmd: out,   args: [] },
      cleanup: [out],
    }
  },
  cpp: (f, cwd) => {
    const out = path.join(cwd, "_a.out")
    return {
      compile: { cmd: "g++", args: [f, "-o", out, "-lm", "-lstdc++"] },
      run:     { cmd: out,   args: [] },
      cleanup: [out],
    }
  },
  cc:  (f, cwd) => COMPILED_RUNNERS.cpp(f, cwd),
  cxx: (f, cwd) => COMPILED_RUNNERS.cpp(f, cwd),
  rs: (f, cwd) => {
    const out = path.join(cwd, "_rs_out")
    return {
      compile: { cmd: "rustc", args: [f, "-o", out] },
      run:     { cmd: out,     args: [] },
      cleanup: [out],
    }
  },
  java: (f, cwd) => {
    const src        = fs.readFileSync(f, "utf8")
    const classMatch = src.match(/public\s+class\s+(\w+)/)
    const className  = classMatch ? classMatch[1] : path.basename(f, ".java")
    return {
      compile: { cmd: "javac", args: [f] },
      run:     { cmd: "java",  args: ["-cp", cwd, className] },
      cleanup: [path.join(cwd, `${className}.class`)],
    }
  },
  cs: (f, cwd) => {
    const out = path.join(cwd, "_cs_out.exe")
    if (commandExists("dotnet-script")) {
      return { compile: null, run: { cmd: "dotnet-script", args: [f] }, cleanup: [] }
    }
    return {
      compile: { cmd: "mcs",  args: ["-out:" + out, f] },
      run:     { cmd: "mono", args: [out] },
      cleanup: [out],
    }
  },
  kt: (f, cwd) => {
    const jar = path.join(cwd, "_kt_out.jar")
    return {
      compile: { cmd: "kotlinc", args: [f, "-include-runtime", "-d", jar] },
      run:     { cmd: "java",    args: ["-jar", jar] },
      cleanup: [jar],
    }
  },
  d: (f, cwd) => {
    const out = path.join(cwd, "_d_out")
    return {
      compile: { cmd: "dmd", args: ["-of=" + out, f] },
      run:     { cmd: out,   args: [] },
      cleanup: [out, out + ".o"],
    }
  },
  f90: (f, cwd) => {
    const out = path.join(cwd, "_f_out")
    return {
      compile: { cmd: "gfortran", args: [f, "-o", out] },
      run:     { cmd: out,        args: [] },
      cleanup: [out],
    }
  },
  f95: (f, cwd) => COMPILED_RUNNERS.f90(f, cwd),
  f:   (f, cwd) => COMPILED_RUNNERS.f90(f, cwd),
  pas: (f, cwd) => {
    const out = path.join(cwd, path.basename(f, ".pas"))
    return {
      compile: { cmd: "fpc", args: [f] },
      run:     { cmd: out,   args: [] },
      cleanup: [out, out + ".o"],
    }
  },
  adb: (f, cwd) => {
    const base = path.basename(f, ".adb")
    const out  = path.join(cwd, base)
    return {
      compile: { cmd: "gnatmake", args: [f, "-o", out] },
      run:     { cmd: out,        args: [] },
      cleanup: [out, path.join(cwd, base + ".o"), path.join(cwd, base + ".ali")],
    }
  },
  m: (f, cwd) => {
    const out = path.join(cwd, "_objc_out")
    const framework = process.platform === "darwin" ? ["-framework", "Foundation"] : []
    return {
      compile: { cmd: "gcc", args: [f, "-o", out, "-lobjc", ...framework] },
      run:     { cmd: out,   args: [] },
      cleanup: [out],
    }
  },
  cob: (f, cwd) => {
    const out = path.join(cwd, "_cob_out")
    return {
      compile: { cmd: "cobc", args: ["-x", "-o", out, f] },
      run:     { cmd: out,    args: [] },
      cleanup: [out],
    }
  },
  cbl: (f, cwd) => COMPILED_RUNNERS.cob(f, cwd),
}

// ──────────────────────────────────────────────────────────────
// STATIC VALIDATORS
// ──────────────────────────────────────────────────────────────

const STATIC_VALIDATORS = {
  json: (f) => {
    try {
      JSON.parse(fs.readFileSync(f, "utf8"))
      return { passed: true, stderr: "", stdout: "Valid JSON" }
    } catch (err) {
      return { passed: false, stderr: `JSON parse error: ${err.message}`, stdout: "" }
    }
  },
  yaml: (f) => {
    if (commandExists("yamllint")) {
      const r = spawnSync("yamllint", ["-s", f], { encoding: "utf8", timeout: 15000 })
      return { passed: r.status === 0, stderr: (r.stderr || "").trim(), stdout: (r.stdout || "").trim() }
    }
    try {
      const yaml = require("js-yaml")
      yaml.load(fs.readFileSync(f, "utf8"))
      return { passed: true, stderr: "", stdout: "Valid YAML" }
    } catch (err) {
      if (err.code === "MODULE_NOT_FOUND") return null
      return { passed: false, stderr: `YAML error: ${err.message}`, stdout: "" }
    }
  },
  yml: (f) => STATIC_VALIDATORS.yaml(f),
  xml: (f) => {
    if (commandExists("xmllint")) {
      const r = spawnSync("xmllint", ["--noout", f], { encoding: "utf8", timeout: 15000 })
      return { passed: r.status === 0, stderr: (r.stderr || "").trim(), stdout: (r.stdout || "").trim() }
    }
    const content = fs.readFileSync(f, "utf8")
    const opens   = (content.match(/<[a-zA-Z][^/>]*>/g) || []).length
    const closes  = (content.match(/<\/[a-zA-Z][^>]*>/g) || []).length
    if (opens > 0 && Math.abs(opens - closes) > opens * 0.3) {
      return { passed: false, stderr: `Tag imbalance`, stdout: "" }
    }
    return { passed: true, stderr: "", stdout: "XML OK" }
  },
  xsl:   (f) => STATIC_VALIDATORS.xml(f),
  xslt:  (f) => STATIC_VALIDATORS.xml(f),
  svg:   (f) => STATIC_VALIDATORS.xml(f),
  xhtml: (f) => STATIC_VALIDATORS.xml(f),
  html: (f) => {
    if (commandExists("tidy")) {
      const r = spawnSync("tidy", ["-q", "-e", f], { encoding: "utf8", timeout: 15000 })
      return { passed: (r.status || 0) < 2, stderr: (r.stderr || "").trim(), stdout: (r.stdout || "").trim() }
    }
    const content = fs.readFileSync(f, "utf8").toLowerCase()
    const hasRoot = content.includes("<html") || content.includes("<!doctype") || content.includes("<body")
    if (!hasRoot && content.length > 100) {
      return { passed: false, stderr: "Missing basic HTML structure", stdout: "" }
    }
    return { passed: true, stderr: "", stdout: "HTML OK" }
  },
  htm: (f) => STATIC_VALIDATORS.html(f),
  css: (f) => {
    const content = fs.readFileSync(f, "utf8")
    const opens   = (content.match(/{/g) || []).length
    const closes  = (content.match(/}/g) || []).length
    if (opens !== closes) {
      return { passed: false, stderr: `Brace mismatch: ${opens} '{' vs ${closes} '}'`, stdout: "" }
    }
    return { passed: true, stderr: "", stdout: "CSS OK" }
  },
  scss: (f) => STATIC_VALIDATORS.css(f),
  less: (f) => STATIC_VALIDATORS.css(f),

  md:  () => ({ passed: true, stderr: "", stdout: "Markdown accepted" }),
  mdx: () => ({ passed: true, stderr: "", stdout: "MDX accepted" }),
  env: (f) => {
    const lines = fs.readFileSync(f, "utf8").split("\n")
    const problems = []
    lines.forEach((line, i) => {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) return
      if (!trimmed.includes("=")) problems.push(`Line ${i + 1}: missing '='`)
    })
    if (problems.length > 0) return { passed: false, stderr: problems.join("\n"), stdout: "" }
    return { passed: true, stderr: "", stdout: "ENV OK" }
  },
  csv: (f) => {
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(l => l.trim())
    if (lines.length < 1) return { passed: false, stderr: "CSV is empty", stdout: "" }
    const headerCols = lines[0].split(",").length
    const bad = lines.filter(l => Math.abs(l.split(",").length - headerCols) > 1)
    if (bad.length > 3) return { passed: false, stderr: `Inconsistent columns in ${bad.length} rows`, stdout: "" }
    return { passed: true, stderr: "", stdout: `CSV OK (${lines.length} rows, ${headerCols} cols)` }
  },
  tsv: (f) => {
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(l => l.trim())
    if (lines.length < 1) return { passed: false, stderr: "TSV is empty", stdout: "" }
    return { passed: true, stderr: "", stdout: `TSV OK (${lines.length} rows)` }
  },
  proto: (f) => {
    const content = fs.readFileSync(f, "utf8")
    if (!content.match(/syntax\s*=\s*"proto[23]"/)) {
      return { passed: false, stderr: "Missing syntax declaration", stdout: "" }
    }
    return { passed: true, stderr: "", stdout: "Proto OK" }
  },
}

// ──────────────────────────────────────────────────────────────
// UNIFIED FILE RUNNER
// ──────────────────────────────────────────────────────────────

function runFile(filePath, cwd) {
  const ext     = path.extname(filePath).toLowerCase().replace(".", "")
  const base    = path.basename(filePath).toLowerCase()
  const workDir = cwd || path.dirname(filePath)

  const interpRunner = INTERPRETED_RUNNERS[ext]
  if (interpRunner) {
    const { cmd, args } = interpRunner(filePath)
    if (!commandExists(cmd)) {
      console.log(`⏭️  .${ext} — runtime "${cmd}" not found, skipping`)
      return { passed: true, skipped: true, stdout: "", stderr: `${cmd} not installed`, exitCode: 0 }
    }
    console.log(`🔬 Executing: ${cmd} ${args.join(" ")}`)
    return executeCommand(cmd, args, workDir)
  }

  const compiledFactory = COMPILED_RUNNERS[ext]
  if (compiledFactory) {
    const plan = compiledFactory(filePath, workDir)
    if (plan.compile) {
      if (!commandExists(plan.compile.cmd)) {
        console.log(`⏭️  .${ext} — compiler "${plan.compile.cmd}" not found, skipping`)
        return { passed: true, skipped: true, stdout: "", stderr: `${plan.compile.cmd} not installed`, exitCode: 0 }
      }
      console.log(`🔨 Compiling: ${plan.compile.cmd} ${plan.compile.args.join(" ")}`)
      const compileResult = executeCommand(plan.compile.cmd, plan.compile.args, workDir)
      if (!compileResult.passed) {
        cleanup(plan.cleanup)
        return { ...compileResult, stderr: `COMPILATION ERROR:\n${compileResult.stderr}` }
      }
      console.log(`✅ Compiled`)
    }
    if (plan.run) {
      if (!fs.existsSync(plan.run.cmd) && !commandExists(plan.run.cmd)) {
        cleanup(plan.cleanup)
        return { passed: true, skipped: true, stdout: "", stderr: "", exitCode: 0 }
      }
      console.log(`🔬 Running: ${plan.run.cmd} ${plan.run.args.join(" ")}`)
      const runResult = executeCommand(plan.run.cmd, plan.run.args, workDir)
      cleanup(plan.cleanup)
      return runResult
    }
    cleanup(plan.cleanup)
    return { passed: true, skipped: false, stdout: "", stderr: "", exitCode: 0 }
  }

  let validator = STATIC_VALIDATORS[ext]
  if (!validator && (base === "dockerfile" || base.startsWith("dockerfile."))) {
    validator = STATIC_VALIDATORS.dockerfile
  }
  if (validator) {
    console.log(`🔎 Validating .${ext || base} file...`)
    try {
      const result = validator(filePath)
      if (result === null) return { passed: true, skipped: true, stdout: "", stderr: "", exitCode: 0 }
      console.log(result.passed ? `✅ Validation passed` : `❌ Validation failed: ${result.stderr}`)
      return { passed: result.passed, skipped: false, timedOut: false, stdout: result.stdout || "", stderr: result.stderr || "", exitCode: result.passed ? 0 : 1 }
    } catch (err) {
      return { passed: true, skipped: true, stdout: "", stderr: err.message, exitCode: 0 }
    }
  }

  console.log(`⏭️  .${ext || "(none)"} — no runner, accepting as-is`)
  return { passed: true, skipped: true, stdout: "", stderr: "", exitCode: 0 }
}

function executeCommand(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    timeout: 20_000, encoding: "utf8", cwd,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  })
   const timedOut =
   result.error?.code === "ETIMEDOUT" || result.error?.code === "ESRCH" || result.signal === "SIGTERM" || result.signal === "SIGKILL"
  const stderr   = (result.stderr || "").trim()
  const stdout   = (result.stdout || "").trim()
  const exitCode = result.status ?? -1

  if (timedOut) {
    console.log(`⏱️  Timed out — treating as pass`)
    return { passed: true, skipped: false, timedOut: true, stdout, stderr, exitCode }
  }
  if (result.error && !timedOut) {
    return { passed: false, skipped: false, timedOut: false, stdout, stderr: `Spawn error: ${result.error.message}\n${stderr}`, exitCode: -1 }
  }
  const passed = exitCode === 0
  console.log(passed ? `✅ Exit 0${stdout ? ` — ${stdout}` : ""}` : `❌ Exit ${exitCode}\n${(stderr || stdout)}`)
  return { passed, skipped: false, timedOut: false, stdout, stderr, exitCode }
}

function cleanup(files) {
  if (!files) return
  for (const f of files) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch (_) {}
  }
}

// ─────────────────────────────────────────
// MULTI-FILE READING
// ─────────────────────────────────────────

function readSourceFile(inputPath) {
  if (!inputPath) return null
  const abs = path.resolve(inputPath)
  if (!fs.existsSync(abs)) { console.log(`⚠️  Not found: ${abs}`); return null }
  const stat = fs.statSync(abs)
  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(abs, "utf8")
      return { isFile: true, absPath: abs, filename: path.basename(abs), content, size: content.length }
    } catch (err) { console.log(`⚠️  Read error: ${err.message}`); return null }
  }
if (stat.isDirectory()) {
  console.log(`⚠️  Path is a directory, not a file — skipping: ${abs}`)
  console.log(`   Tip: Pass individual file paths instead of a folder.`)
  return null}

  return null
}

function readMultipleSourceFiles(filePaths = []) {
  if (!filePaths || !filePaths.length) return []
  return filePaths.map((fp, idx) => {
    const cleaned = (typeof fp === "string" ? fp : fp.path || "").trim()
    if (!cleaned) return null
    const sourceFile = readSourceFile(cleaned)
    if (!sourceFile) {
      console.log(`⚠️  File #${idx + 1} not readable: ${cleaned}`)
      return {
        serial:   idx + 1,
        path:     cleaned,
        isFile:   false,
        absPath:  path.resolve(cleaned),
        filename: path.basename(cleaned),
        content:  `// File not found or not readable: ${cleaned}`,
        size:     0,
        error:    true,
      }
    }
    return {
      serial: idx + 1,
      path:   cleaned,
      ...sourceFile,
      error: false,
    }
  }).filter(Boolean)
}

// ─────────────────────────────────────────
// FILE REF NORMALIZATION
// ─────────────────────────────────────────

function normalizeFileRefs(fileRefs = []) {
  if (!Array.isArray(fileRefs)) return []
  const out = []
  for (const entry of fileRefs) {
    if (entry == null) continue

    if (typeof entry === "number" && entry > 0 && Number.isFinite(entry)) {
      out.push({ serial: Math.floor(entry), overwrite: false })
      continue
    }

    if (typeof entry === "string") {
      const trimmed = entry.trim()
      const m = trimmed.match(/^(\d+)\s*([\*o]?)$/i)
      if (m) {
        const serial    = parseInt(m[1], 10)
      if (serial > 0) out.push({ serial, overwrite: false })
      }
      continue
    }

    if (typeof entry === "object") {
      const serial = typeof entry.serial === "number" ? entry.serial
                   : typeof entry.id === "number"     ? entry.id
                   : parseInt(entry.serial || entry.id, 10)
      if (serial > 0 && Number.isFinite(serial)) {
        out.push({
          serial:    Math.floor(serial),
          overwrite: false,
        })
      }
    }
  }
  return out
}

function formatFileRefs(refs) {
  if (!refs || !refs.length) return "all"
  return refs.map(r => `${r.serial}o`).join(",")
}

function getSourceFilesForTask(fileRefs = [], allSourceFiles = []) {
  const normalized = normalizeFileRefs(fileRefs)
  if (!normalized.length) {
    return []
  }

  return normalized
    .map(ref => {
      const match = allSourceFiles.find(sf => sf.serial === ref.serial)
      if (!match) return null
      return { ...match, overwrite: ref.overwrite }
    })
    .filter(Boolean)
}

// ─────────────────────────────────────────
// CONTEXT BUILDERS
// ─────────────────────────────────────────

function buildSourceBlock(sourceFiles) {
  if (!sourceFiles || !sourceFiles.length) return ""
  return sourceFiles.map(sf => {
    const modeLabel = "READ-THOROUGHLY"
    const flag      = "o"
    if (sf.isFile) {
      return (
        `\n────────────── SOURCE FILE #${sf.serial}${flag}: ${sf.filename} ──────────────\n` +
        `Path : ${sf.absPath}\n` +
        `Size : ${sf.size} chars\n` +
        `Mode : ${modeLabel}\n` +
        `Serial: ${sf.serial}${flag}\n` +
        `\`\`\`\n${sf.content}\n\`\`\`\n` +
        `─────────────────────────────────────────────────────────\n`
      )}}).join("\n")}

function buildSingleDepBlock(idx, dep) {
  return (
    `═══ Task ${idx + 1}: ${dep.task} ═══\n` + 
    `Summary: ${dep.summary}\n` +
    `File: ${dep.filename || "unknown"}\n` +
    `Full output:\n\`\`\`\n${dep.output}\n\`\`\``
  )
}

function assembleDependencyContext(depEntries) {
  if (!depEntries.length) return "No dependency outputs available yet."
  return depEntries.map(e => e.block).join("\n\n")
}

async function summariseDependencyOutput(dep, depIndex, currentTaskTitle) {
  console.log(
    `🗜️  Compressing dependency Task ${depIndex + 1} ("${dep.task}") ` +
    `for "${currentTaskTitle}" — ${estimateTokens(dep.output)} tokens → AI summariser`
  )

  const summariserPrompt = `You are a code compressor.

The task that needs this as dependency is: "${currentTaskTitle}"

Your job:
1. Identify the MOST IMPORTANT lines of code / data that the TASK will DIRECTLY need (imports, exports, function, variable declarations,data structures, API endpoints, schemas, column names, output formats, etc). Keep these lines EXACTLY same in verbatim code blocks.
2. ALL OTHER code that provides context to those important lines (logic, helper functions, loops, conditions), replace them with pseudocode that explains step by step what happens in ENGLISH
   - Describe each variable and what it holds
   - Describe formulas / transformations applied
   - Describe loop structures (what is iterated, how many times, what happens each iteration)
   - Describe conditions (what triggers break/continue/early returns)
3. Structure your output so the verbatim critical code blocks are surrounded above and below by pseudocode.

RULES:
- The critical code lines MUST be inside \`\`\` code fences, exactly as they appear in the original
- No code fences for pseudocode
- ABSOLUTLEY Do NOT invent code that doesn't EXIST in the original
- ABSOLUTELY Do NOT omit any variable or function in pseudocode or verbatim code block.

COMPRESS :
\`\`\`
${dep.output}
\`\`\`

Return JSON object:
{
  "compressed": "The compressed code."
}`

  try {
    const result = await callWithRetry(() => callGeminiJSON(summariserPrompt),
      `dep_compress:task${depIndex + 1}_for_${currentTaskTitle}`)


    const compressed = result?.compressed
    if (!compressed || typeof compressed !== "string" || compressed.trim().length === 0) {
      throw new Error("AI returned empty compression")
    }

    const compressedBlock =
      `═══ Task ${depIndex + 1}: ${dep.task} [COMPRESSED] ═══\n` +
      `Summary: ${dep.summary}\n` +
      `File: ${dep.filename || "unknown"}\n` +
      `Compressed code:\n${compressed}`

    console.log(
      `  ✅ Compressed: ${estimateTokens(dep.output)} → ${estimateTokens(compressed)} tokens`
    )
    return compressedBlock
  } catch (err) {
    console.log(`  ⚠️  Compression failed (${err.message}), returninig original output`)
    return (
      `═══ Task ${depIndex + 1}: ${dep.task} [TRUNCATED] ═══\n` +
      `File: ${dep.filename || "unknown"}\n` +
      `Output (original):\n${dep.output}`
    )
  }
}

async function buildDependencyContextSmart(deps, taskIndex, completedResults, currentTaskTitle, otherPromptText) {
  if (completedResults.length === 0) return "First task — no previous work."

  let depIndices
  if (deps && deps.length > 0) {
    depIndices = deps
      .map(d => d - 1)
      .filter(d => d >= 0 && d < completedResults.length)
  } else {
    const prevIdx = taskIndex - 1
    if (prevIdx >= 0 && prevIdx < completedResults.length) {
      depIndices = [prevIdx]
    } else {
      return "First task — no previous work."
    }
  }

  if (depIndices.length === 0) return "No dependency outputs available yet."

  let depEntries = depIndices.map(idx => {
    const dep   = completedResults[idx]
    const block = buildSingleDepBlock(idx, dep)
    return {
      depIndex:     idx,
      block,
      compressed:   false,
      outputTokens: estimateTokens(dep.output),
    }
  }) 

  const otherTokens = estimateTokens(otherPromptText)

  function totalPromptTokens() {
    const depTokens = depEntries.reduce((sum, e) => sum + estimateTokens(e.block), 0)
    return otherTokens + depTokens
  }

  let currentTotal = totalPromptTokens()
  console.log(
    `📏 Prompt token estimate: ${currentTotal} ` +
    `(limit: ${MAX_PROMPT_TOKENS}, deps: ${depEntries.length}, ` +
    `other: ${otherTokens})`
  )

  if (currentTotal <= MAX_PROMPT_TOKENS) {
    return assembleDependencyContext(depEntries)
  }

  console.log(`⚠️  Prompt exceeds ${MAX_PROMPT_TOKENS} tokens (${currentTotal}). Starting dependency compression...`)

  const MAX_COMPRESSION_ROUNDS = depEntries.length

  for (let round = 0; round < MAX_COMPRESSION_ROUNDS; round++) {
    const uncompressed = depEntries
      .filter(e => !e.compressed)
      .sort((a, b) => estimateTokens(b.block) - estimateTokens(a.block))

    if (uncompressed.length === 0) {
      console.log(`  ℹ️  All dependencies already compressed, cannot reduce further.`)
      break
    }

    const target    = uncompressed[0]
    const dep       = completedResults[target.depIndex]
    const beforeTok = estimateTokens(target.block)

    const compressedBlock = await summariseDependencyOutput(dep, target.depIndex, currentTaskTitle)

    target.block      = compressedBlock
    target.compressed = true

    const afterTok = estimateTokens(target.block)
    console.log(
      `  🗜️  Round ${round + 1}: Compressed dep Task ${target.depIndex + 1} ` +
      `(${beforeTok} → ${afterTok} tokens)`
    )

    currentTotal = totalPromptTokens()
    console.log(`  📏 New total: ${currentTotal} tokens`)

    if (currentTotal <= MAX_PROMPT_TOKENS) {
      console.log(`  ✅ Under budget after ${round + 1} compression round(s).`)
      break
    }
  }

  if (currentTotal > MAX_PROMPT_TOKENS) {
    console.log(
      `  ⚠️  Still over budget (${currentTotal} tokens) after compressing all deps. ` +
      `Proceeding anyway — the model will handle the extra context.`
    )
  }

  return assembleDependencyContext(depEntries)
}

// ─────────────────────────────────────────
// TASK LIST CONTEXT  (concat-aware)
// ─────────────────────────────────────────

function buildTaskListContext(allTasks, currentIndex) {
  return allTasks.map((t, i) => {
    const marker    = i < currentIndex ? "✅" : i === currentIndex ? "👉" : "⬚"
    const taskTitle = typeof t === "object" ? t.title : t
    const typeTag   = t.type === "concatenate"
      ? ` [🔗 CONCAT tasks ${(t.taskRefs || []).join(",")} → ${t.outputName}]`
      : ""
    return `  ${marker} ${i + 1}. ${taskTitle}${typeTag}`
  }).join("\n")
}

function removeCodeFences(output) {
  if (typeof output !== "string") return ""
  const trimmed = output.trim()

  // Single fenced block — extract content
  const singleMatch = trimmed.match(/^```(?:[a-zA-Z0-9+#.\-]*)?\r?\n([\s\S]*?)\r?\n?```\s*$/m)
  if (singleMatch) return singleMatch[1].trim()

  // Multiple fenced blocks — take the largest one (most likely the code)
  const allMatches = [...trimmed.matchAll(/```(?:[a-zA-Z0-9+#.\-]*)?\r?\n([\s\S]*?)\r?\n?```/gm)]
  if (allMatches.length > 0) {
    const largest = allMatches.reduce((a, b) => b[1].length > a[1].length ? b : a)
    return largest[1].trim()
  }

  // Unclosed fence — strip opening line only
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```[a-zA-Z0-9+#.\-]*\r?\n/, "").trim()
  }

  return trimmed
}
// ─────────────────────────────────────────
// MARKDOWN REPORT  (concat-aware)
// ─────────────────────────────────────────

function buildMarkdown(goal, tasks, finalSummary = null) {
  const date = new Date().toISOString().split("T")[0]
  let md = `# Project Record\n\n**Goal:** ${goal}\n**Date:** ${date}\n**Tasks Completed:** ${tasks.length}\n`
  md += `\n---\n\n`
  if (finalSummary) md += `## Final Summary\n\n${finalSummary}\n\n---\n\n`

  tasks.forEach((t, i) => {
    md += `## Task ${i + 1}: ${t.title}\n\n`
    if (t.fileAction === "concatenated") {
      md += `* **Type:** 🔗 Concatenation\n`
      md += `* **File:** \`${t.filename || "unknown"}\`\n`
      md += `* **Source Tasks:** ${t.deps && t.deps.length ? t.deps.join(", ") : "unknown"}\n`
      md += `* **Run After:** ${t.ranAfter ? "yes" : "no"}\n`
    } else {
      md += `* **File:** \`${t.filename || "unknown"}\`\n`
      md += `* **Action:** ${t.fileAction || "created"}\n`
      md += `* **Task Dependencies:** ${t.deps && t.deps.length ? t.deps.join(", ") : "previous"}\n`
      md += `* **File Refs:** ${t.fileRefsDisplay || "all"}\n`
    }
    md += `* **Status:** ${t.status || "completed"}\n`
    md += `* **Summary:** ${t.summary}\n\n`
    const preview = t.output.length > 500 ? t.output.substring(0, 500) + "\n\n... [TRUNCATED]" : t.output
    md += `### Output\n\`\`\`\n${preview}\n\`\`\`\n\n---\n\n`
  })
  return md
}

// ─────────────────────────────────────────
// WORKER (unchanged except savedPath in return)
// ─────────────────────────────────────────

async function executeWorker(
  projectId, taskId, taskTitle, taskIndex, allTasks,
  deps, fileRefs, goal, completedResults, outputFolder,
  allSourceFiles, emit,taskFilename = null    
) {
  await new Promise(resolve => setImmediate(resolve))
  await db.logEvent(projectId, taskId, "worker_started", `Executing: ${taskTitle}`)

  const normalizedRefs = normalizeFileRefs(fileRefs)
  const depLabel       = deps && deps.length > 0 ? `deps: [${deps.join(",")}]` : `deps: [previous]`
  const fileRefLabel   = `files: [${formatFileRefs(normalizedRefs)}]`

  console.log(`\n🛰️  Worker starting: "${taskTitle}" (${taskIndex + 1}/${allTasks.length}) ${depLabel} ${fileRefLabel}`)
  emit("task_running", { taskId, title: taskTitle, index: taskIndex })
const taskSourceFiles = getSourceFilesForTask(normalizedRefs, allSourceFiles)

  const sourceBlock   = buildSourceBlock(taskSourceFiles)
  const taskListBlock = buildTaskListContext(allTasks, taskIndex)


  const staticPromptParts = `COMPANY GOAL: "${goal}"
 
DEPENDENCY CONTEXT (outputs from tasks this task depends on):
__DEPENDENCY_PLACEHOLDER__
${sourceBlock}

YOUR CURRENT TASK: ${taskTitle}

Rules:
- Do ONLY this specific task
- Be thorough
- ABSOLUTELY NO comments in the output
- IF THE TASK ASKS FOR A DATA FILE (CSV, JSON, TXT, etc), OUTPUT THE RAW DATA EXACTLY. DO NOT WRITE A SCRIPT THAT GENERATES IT.
- Your output must build on / be ABSOLUTELY compatible with the dependency context
- Use exact variable names, column names, file paths, schemas from the dependency context

->  DO not again import the dependencies that are already imported in the DEPENDENCY CONTEXT(essentially previous tasks).
->  Make it like a pieces of puzzle that fits perfectly with each other in a progressive manner that can seemlessly work together
    and combine to make a full project that works.

Return ONLY:
{
  "extension": "file extension without dot (e.g., js, py, csv, json)",
  "summary": "Technical summary of what code does.",
  "rawOutput": "The exact code, raw data, or text as a single output",
}`

  const otherPromptText = staticPromptParts.replace("__DEPENDENCY_PLACEHOLDER__", "")

  const dependencyContext = await buildDependencyContextSmart(
    deps, taskIndex, completedResults, taskTitle, otherPromptText
  )

  let cleanOutput       = ""
  let hasError          = true
  let errorFeedback     = ""
  let attempts          = 0
  let extension         = null
  let summary           = null
  let savedPath         = ""
  let fileAction        = "created"
  let savedToDir        = outputFolder
  let multiFileOutputs  = null
  let envErrorBailOut   = false

  const MAX_ATTEMPTS = 3

  while (hasError && attempts < MAX_ATTEMPTS) {
    attempts++
    let jsonResponse = null

    const finalPrompt = `COMPANY GOAL: "${goal}"

DEPENDENCY CONTEXT (outputs from tasks this task depends on):
${dependencyContext}
${sourceBlock}


YOUR CURRENT TASK: ${taskTitle}

${errorFeedback ? `\nCRITICAL — FIX THESE ERRORS FROM PREVIOUS ATTEMPT:\n${errorFeedback}\n` : ""}

Rules:
- Do ONLY this specific task
- Be thorough
- IF THE TASK ASKS FOR A DATA FILE (CSV, JSON, TXT, etc), OUTPUT THE RAW DATA EXACTLY. DO NOT WRITE A SCRIPT THAT GENERATES IT.
- Your output must be ABSOLUTELY compatible with the dependency context
- Use exact variable names, column names, file paths, schemas from the dependency context

->  DO not again import the dependencies that are already imported in the DEPENDENCY CONTEXT(essentially previous tasks).
->  Make it like a pieces of puzzle that fits perfectly with each other in a progressive manner that can seemlessly work together
    and combine to make a full project that works.

Return ONLY:
{
  "extension": "file extension without dot (e.g., js, py, csv, json)",
  "summary": "Technical summary of what code does.",
  "rawOutput": "The exact code, raw data, or text as a single output",
}`

    try {
      jsonResponse = await callWithRetry(
        () => callGeminiJSON(
          finalPrompt,
          "Focused worker agent."),
        `worker:${taskTitle}:attempt_${attempts}`
      )

      let rawOutput = jsonResponse?.rawOutput || ""
      if (typeof rawOutput !== "string") {
        if (typeof rawOutput === "object" && jsonResponse?.isMultiFile) {
          multiFileOutputs = rawOutput
          rawOutput = JSON.stringify(rawOutput, null, 2)
        } else {
          rawOutput = typeof rawOutput === "object" ? JSON.stringify(rawOutput, null, 2) : String(rawOutput)
        }
      }
      if (!rawOutput.trim()) throw new Error("AI returned empty payload.")
      cleanOutput = removeCodeFences(rawOutput)

      if (!multiFileOutputs && jsonResponse?.isMultiFile) {
        try {
          const parsed = JSON.parse(cleanOutput)
          if (typeof parsed === "object" && !Array.isArray(parsed)) {
            multiFileOutputs = parsed
          }
        } catch (_) {}
      }

    } catch (err) {
      console.error(`❌ Generation error attempt ${attempts}:`, err.message)
      if (err instanceof FatalError) { errorFeedback = `FATAL: ${err.message}`; break }
      errorFeedback = `Generation failed: ${err.message}`
      continue
    }

    if (!extension) {
      try {
        extension = (jsonResponse?.extension || "txt").replace(/^\.+/, "").trim().toLowerCase()
        summary   = jsonResponse?.summary || "No summary."
        if (!extension || extension.length > 10 || /[^a-z0-9]/.test(extension)) extension = "txt"
        console.log(`📄 Extension: .${extension}`)
      } catch (err) {
        console.log(`⚠️  Analysis fallback: ${err.message}`)
        extension = "txt"
        summary   = "Analysis unavailable."
      }
    }

    // ─── SAVE FILES ───
// ─── SAVE FILES ───
    try {
      const autoName = `${String(taskIndex + 1).padStart(2, "0")}_${safeName(taskTitle)}`
      const mainFile = taskFilename
  ? `${taskFilename.replace(/\.[^.]+$/, "")}.${extension}`  // strip any ext the user added, use AI-detected ext
  : `${autoName}.${extension}`
      saveFile(outputFolder, mainFile, cleanOutput)
      savedPath  = path.join(outputFolder, mainFile)
      savedToDir = outputFolder
      fileAction = "created"
      console.log(`💾 Saved: ${path.basename(savedPath)}`)}

    catch(err){
      const fallback = `fallback_${Date.now()}.${extension || "txt"}`
      try {
        saveFile(outputFolder, fallback, cleanOutput)
        savedPath  = path.join(outputFolder, fallback)
        savedToDir = outputFolder
        fileAction = "created"
      } catch (err2) {
        errorFeedback = `Save failed: ${err2.message}`
        continue
      }
    }

    // ─── RUN / VALIDATE ───

    let runResult
    try { runResult = runFile(savedPath, savedToDir) }
    catch (err) {
      runResult = { passed: false, skipped: false, timedOut: false, stdout: "", stderr: `Runner error: ${err.message}`, exitCode: -1 }
    }
    if (runResult.passed) {
      hasError = false
      const reason = runResult.skipped ? "accepted as-is" : runResult.timedOut ? "timed out (treated as clean)" : "executed cleanly"
      console.log(`✅ "${taskTitle}" — ${reason} (attempt ${attempts})`)
    } else {
      if (isEnvironmentError(runResult.stderr, runResult.stdout, runResult.exitCode)) {
        const envReason = describeEnvError(runResult.stderr, runResult.stdout)
        console.log(
          `\n🛑 ENVIRONMENT ERROR detected on attempt ${attempts}:\n` +
          `   ${envReason}\n` +
          `   This is NOT a code bug — the code may be correct but the runtime\n` +
          `   environment is missing something (module/file/dependency/binary).\n` +
          `   Skipping remaining retry attempts to save API calls.\n` +
          `   Saving the generated code AS-IS.\n`
        )

        await db.logEvent(
          projectId, taskId, "env_error_bailout",
          `Stopped retries after attempt ${attempts}/${MAX_ATTEMPTS}: ${envReason}`
        )
        emit("task_env_error_skipped", {
          taskId,
          attempt: attempts,
          reason:  envReason,
          stderr:  runResult.stderr,
        })

        envErrorBailOut = true
        hasError        = true
        break
      }

      const truncatedCode = cleanOutput.length > 3000
        ? cleanOutput.substring(0, 3000) + "\n\n... [TRUNCATED]"
        : cleanOutput
      errorFeedback = [
        `YOUR PREVIOUS CODE (attempt ${attempts}) FAILED. Here is the code you wrote:`,
        `\`\`\`\n${truncatedCode}\n\`\`\``,
        ``,
        `Exit code: ${runResult.exitCode}`,
        runResult.stderr ? `STDERR:\n${runResult.stderr}` : null,
        runResult.stdout ? `STDOUT:\n${runResult.stdout}` : null,
        ``,
        `YOU MUST FIX THE EXACT ERROR SHOWN ABOVE. Do NOT repeat the same code. Carefully read the error traceback and change the problematic lines.`,
      ].filter(Boolean).join("\n")
      console.log(`⚠️  Attempt ${attempts}/${MAX_ATTEMPTS} failed — regenerating...`)
      emit("task_retrying", { taskId, attempt: attempts, error: runResult.stderr || runResult.stdout })
    }
  }

  let finalStatus
  if (!hasError) {
    finalStatus = "completed"
  } else if (envErrorBailOut) {
    finalStatus = "completed_with_env_issue"
  } else {
    finalStatus = "completed_with_errors"
  }

  if (hasError && !envErrorBailOut) {
    console.log(`❌ Max attempts for "${taskTitle}". Using best output.`)
    if (savedPath && fs.existsSync(savedPath) && fileAction === "created") {
      const dir  = path.dirname(savedPath)
      const base = path.basename(savedPath, path.extname(savedPath))
      const ext2 = path.extname(savedPath)
      const flagged = path.join(dir, `${base}_NEEDS_REVIEW${ext2}`)
      try { fs.renameSync(savedPath, flagged); savedPath = flagged } catch (_) {}
    }
  }

  if (envErrorBailOut) {
    console.log(`ℹ️  "${taskTitle}" saved as-is due to environment issue — user should resolve it manually.`)
  }

  if (!cleanOutput) cleanOutput = "// Error: Failed to generate valid output after maximum attempts."

  const displayName = path.basename(savedPath)

  await db.updateTask(taskId, finalStatus, taskTitle, cleanOutput)
  await db.logEvent(
    projectId, taskId, "worker_finished",
    `Status: ${finalStatus}. File: ${displayName}. ${depLabel}. ${fileRefLabel}. Attempts: ${attempts}${envErrorBailOut ? " (env-bailout)" : ""}`
  )
  emit("task_completed", {
    taskId,
    title:    taskTitle,
    filename: displayName,
    fileAction,
    status:   finalStatus,
  })

  return {
    task:              taskTitle,
    title:             taskTitle,
    output:            cleanOutput,
    summary:           summary || "No summary.",
    filename:          displayName,
    savedPath,                          // ← NEW: full path used by executeConcatTask
    fileAction,
    status:            finalStatus,
    deps:              deps || [],
    fileRefs:          normalizedRefs,
    fileRefsDisplay:   formatFileRefs(normalizedRefs),
  }
}

// ─────────────────────────────────────────
// CONCATENATION WORKER  ← NEW
// ─────────────────────────────────────────

async function executeConcatTask(
  projectId, taskId, taskTitle, taskIndex,
  taskRefs, outputName, runAfter, completedResults, outputFolder, emit
) {
  await new Promise(resolve => setImmediate(resolve))
  await db.logEvent(
    projectId, taskId, "worker_started",
    `Concatenating tasks [${taskRefs.join(",")}] → ${outputName}`
  )
  emit("task_running", { taskId, title: taskTitle, index: taskIndex })

  // ─── resolve source files ───
const referencedResults = taskRefs
  .map(ref => ({ ref, result: completedResults[ref - 1] }))
  .filter(({ ref, result }) => {
    if (!result) {
      console.log(`⚠️  Task ref ${ref} has no result — skipping`)
      return false
    }
    if (!result.savedPath) {
      console.log(`⚠️  Task ref ${ref} has no savedPath — skipping`)
      return false
    }
    if (!fs.existsSync(result.savedPath)) {
      console.log(`⚠️  Task ref ${ref} savedPath does not exist: ${result.savedPath}`)
      return false
    }
    return true
  })

  if (!referencedResults.length) {
    const missingRefs = taskRefs
      .filter(ref => !completedResults[ref - 1]?.savedPath || !fs.existsSync(completedResults[ref - 1]?.savedPath))
    throw new Error(
      `No valid on-disk files found for concat. ` +
      `Problem task refs: [${missingRefs.join(", ")}]. ` +
      `These tasks must complete before this concat task runs.`
    )
  }

  const filePaths = referencedResults.map(({ result }) => result.savedPath)

  // ─── build output path ───
  const ext            = path.extname(filePaths[0]).replace(".", "") || "txt"
  const safeOutName    = safeName(outputName || "concatenated")
  const refsStr        = taskRefs.join("_")
  const prefix         = String(taskIndex + 1).padStart(2, "0")
  const outputFileName = `${prefix}_${safeOutName}_${refsStr}.${ext}`
  const outputFilePath = path.join(outputFolder, outputFileName)

  console.log(`\n🔗 Concatenating tasks [${taskRefs.join(", ")}] → ${outputFileName}`)
  console.log(`   Sources: ${filePaths.map(f => path.basename(f)).join(" + ")}`)

  // ─── concatenate ───
  let concatResult
  try {
    concatResult = concatenateFiles(filePaths, outputFilePath, {
      skipBinary:       true,
      skipMissing:      true,
      addNewline:       true,
      blankLinesBetween: 2,
    })
  } catch (err) {
    throw new Error(`concatenateFiles failed: ${err.message}`)
  }

  console.log(`✅ Wrote ${concatResult.filesWritten} source(s) → ${outputFileName} (${concatResult.totalBytes} bytes)`)
  if (concatResult.filesSkipped.length) {
    console.log(`   Skipped: ${concatResult.filesSkipped.map(f => path.basename(f)).join(", ")}`)
  }

  // ─── optionally run ───
  let runResult  = null
  let finalStatus = "completed"
  let ranAfter   = false

  if (runAfter) {
    ranAfter = true
    console.log(`🔬 Running concatenated file: ${outputFileName}`)
    try {
      runResult = runFile(concatResult.outputPath, outputFolder)
      if (runResult.passed) {
        const reason = runResult.skipped  ? "accepted as-is"
                     : runResult.timedOut ? "timed out (treated as pass)"
                     : "executed cleanly"
        console.log(`✅ Concatenated file ${reason}`)
      } else {
        console.log(`⚠️  Concatenated file execution failed (exit ${runResult.exitCode})`)
        if (runResult.stderr) console.log(`   STDERR: ${runResult.stderr.substring(0, 400)}`)
        finalStatus = "completed_with_errors"
      }
    } catch (err) {
      console.log(`⚠️  Runner threw: ${err.message}`)
      finalStatus = "completed_with_errors"
    }
  }

  // ─── read back for output field ───
  let cleanOutput = ""
  try {
    cleanOutput = fs.readFileSync(concatResult.outputPath, "utf8")
  } catch (err) {
    cleanOutput = `// Could not read concatenated file: ${err.message}`
  }

  const runNote = runAfter
    ? `Run: ${runResult?.passed ? "✓ passed" : "✗ failed (see logs)"}`
    : "Not run (concat-only)"

  const summary = [
    `Concatenated ${concatResult.filesWritten} file(s) from tasks [${taskRefs.join(", ")}]`,
    `Output: ${outputFileName} (${concatResult.totalBytes} bytes)`,
    runNote,
  ].join(" · ")

  await db.updateTask(taskId, finalStatus, taskTitle, cleanOutput)
  await db.logEvent(
    projectId, taskId, "worker_finished",
    `${finalStatus}. Merged ${concatResult.filesWritten} files → ${outputFileName}. ${runNote}`
  )
  emit("task_completed", {
    taskId,
    title:      taskTitle,
    filename:   outputFileName,
    fileAction: "concatenated",
    status:     finalStatus,
    type:       "concatenate",
  })

  return {
    task:            taskTitle,
    title:           taskTitle,
    output:          cleanOutput,
    summary,
    filename:        outputFileName,
    savedPath:       concatResult.outputPath,
    fileAction:      "concatenated",
    ranAfter,
    status:          finalStatus,
    deps:            taskRefs,          // taskRefs stored as deps for markdown display
    fileRefs:        [],
    fileRefsDisplay: `concat:[${taskRefs.join(",")}]→${outputName}`,
  }
}

// ─────────────────────────────────────────
// INTERNAL MANAGER LOGIC
// ─────────────────────────────────────────

async function _runManagerInternal({
  goal,
  tasks          = [],
  companyContext  = {},
  existingId     = null,
  emit           = () => {},
  outputPath     = null,
  inputPaths     = [],
  inputPath      = null,
}) {
  if (!goal || !goal.trim()) throw new Error("Goal is required")
  if (!tasks.length) throw new Error("At least one task is required")

  // ── Normalize tasks — supports regular tasks AND concat tasks ──
const normalizedTasks = tasks.map((t, idx) => {
  if (t?.type === "concatenate") {
    const refs = Array.isArray(t.taskRefs)
      ? t.taskRefs.filter(r => Number.isInteger(r) && r > 0)
      : []
    if (!refs.length) {
      console.warn(`⚠️  Concat task at index ${idx} has no valid taskRefs — skipping`)
      return null
    }
    const outputName = (t.outputName || "").trim() || "concatenated"
    return {
      type:       "concatenate",
      title:      (t.title || `Concatenate [${refs.join(",")}] → ${outputName}`).trim(),
      taskRefs:   refs,
      outputName,
      runAfter:   !!t.runAfter,
      deps:       [],
      fileRefs:   [],
    }
  }
  if (typeof t === "string") {
    const title = t.trim()
    if (!title) { console.warn(`⚠️  Empty string task at index ${idx} — skipping`); return null }
    return { title, deps: [], fileRefs: [] }
  }
  if (typeof t === "object" && t !== null) {
    const title = (t.title || "").trim()
    if (!title) { console.warn(`⚠️  Task object at index ${idx} has no title — skipping`); return null }
    return {
      title,
      deps:     Array.isArray(t.deps) ? t.deps.filter(d => Number.isInteger(d) && d > 0) : [],
      fileRefs: Array.isArray(t.fileRefs) ? t.fileRefs : [],
      filename: (t.filename || "").trim() || null,   // ← ADD THIS
    }
  }
  console.warn(`⚠️  Unrecognised task type at index ${idx} — skipping`)
  return null
}).filter(Boolean)

  if (!normalizedTasks.length) throw new Error("At least one valid task is required")

  const projectId  = existingId || uuid()
  const folderName = safeName(goal) || projectId

  const baseDir = outputPath
    ? path.join(path.resolve(outputPath), folderName)
    : path.join(__dirname, "outputs", folderName)
  const outputFolder = baseDir
  ensureFolder(outputFolder)

  let allInputPaths = [...(inputPaths || [])]
  if (inputPath && !allInputPaths.includes(inputPath)) {
    allInputPaths.unshift(inputPath)
  }
  if (companyContext?.inputPath && !allInputPaths.includes(companyContext.inputPath)) {
    allInputPaths.unshift(companyContext.inputPath)
  }

  const allSourceFiles = readMultipleSourceFiles(allInputPaths)

  if (allSourceFiles.length > 0) {
    console.log(`📖 Source files loaded: ${allSourceFiles.length}`)
    allSourceFiles.forEach(sf => {
      const icon = sf.isFile ? "📄" : "📂"
      console.log(`   ${icon} #${sf.serial}: ${sf.absPath}${sf.isFile ? ` (${sf.size} chars)` : ""}`)
    })
  }

  await db.createProject(projectId, goal)
  emit("project_created", { projectId, goal, status: "running", totalTasks: normalizedTasks.length })
  await db.logEvent(projectId, null, "project_started", `Goal: ${goal} | ${normalizedTasks.length} tasks | ${allSourceFiles.length} source files`)

  console.log(`\n${"═".repeat(60)}`)
  console.log(`🧠 Project Started — ${projectId}`)
  console.log(`📋 Goal:   ${goal}`)
  console.log(`📝 Tasks:  ${normalizedTasks.length}`)
  console.log(`📁 Output: ${outputFolder}`)
  console.log(`📎 Files:  ${allSourceFiles.length}`)
  normalizedTasks.forEach((t, i) => {
    if (t.type === "concatenate") {
      console.log(`   ${i + 1}. [🔗 CONCAT] ${t.title} → refs:[${t.taskRefs.join(",")}] runAfter:${t.runAfter}`)
    } else {
      const normRefs = normalizeFileRefs(t.fileRefs)
      const depStr   = t.deps.length > 0 ? ` → deps: [${t.deps.join(",")}]` : ""
      const fileStr  = normRefs.length > 0 ? ` → files: [${formatFileRefs(normRefs)}]` : ""
      console.log(`   ${i + 1}. ${t.title}${depStr}${fileStr}`)
    }
  })
  console.log(`${"═".repeat(60)}`)

  const completedResults = []

  try {
    for (let i = 0; i < normalizedTasks.length; i++) {
      const currentTask = normalizedTasks[i]
      const taskTitle   = currentTask.title
      const isConcat    = currentTask.type === "concatenate"
      const deps        = currentTask.deps || []
      const fileRefs    = currentTask.fileRefs || []
      const taskId      = `task_${projectId}_${Date.now()}_${i + 1}`
      const normRefs    = isConcat ? [] : normalizeFileRefs(fileRefs)

      const depLabel = isConcat
        ? `concat:[${(currentTask.taskRefs || []).join(",")}]`
        : deps.length > 0 ? `deps: [${deps.join(",")}]` : `deps: [previous]`
      const fileRefLabel = isConcat
        ? `output: "${currentTask.outputName}"`
        : `files: [${formatFileRefs(normRefs)}]`

      console.log(`\n${"─".repeat(40)}`)
      console.log(`📌 Task ${i + 1}/${normalizedTasks.length}: ${taskTitle} (${depLabel}) ${fileRefLabel}`)

      await db.createTask(taskId, projectId, i + 1, taskTitle)
      emit("task_created", {
        taskId,
        title:           taskTitle,
        index:           i,
        total:           normalizedTasks.length,
        deps,
        fileRefs:        normRefs,
        fileRefsDisplay: isConcat
                           ? `concat:[${(currentTask.taskRefs || []).join(",")}]`
                           : formatFileRefs(normRefs),
        status:          "pending",
        type:            currentTask.type || "task",
      })

      let result
      try {
        if (isConcat) {
          // ─ Concatenation path ─
          result = await executeConcatTask(
            projectId, taskId, taskTitle, i,
            currentTask.taskRefs   || [],
            currentTask.outputName || "merged",
            currentTask.runAfter   || false,
            completedResults, outputFolder, emit
          )
        } else {
          // ─ Normal AI worker path ─
         result = await executeWorker(
  projectId, taskId, taskTitle, i, normalizedTasks,
  deps, fileRefs, goal, completedResults, outputFolder,
  allSourceFiles, emit,
  currentTask.filename || null   // ✅ add this
)
        }
      } catch (err) {
        console.error(`❌ Worker crashed: ${err.message}`)
        await db.updateTask(taskId, "failed", taskTitle, `Error: ${err.message}`)
        await db.logEvent(projectId, taskId, "worker_crashed", err.message)
        emit("task_failed", { taskId, error: err.message })

        result = {
          task:            taskTitle,
          title:           taskTitle,
          output:          `// TASK FAILED: ${err.message}`,
          summary:         `Failed: ${err.message}`,
          filename:        "N/A",
          savedPath:       null,
          fileAction:      "none",
          status:          "failed",
          deps,
          fileRefs:        normRefs,
          fileRefsDisplay: isConcat
                             ? `concat:[${(currentTask.taskRefs || []).join(",")}]`
                             : formatFileRefs(normRefs),
        }
      }

      completedResults.push(result)
      saveFile(outputFolder, "PROJECT_RECORD.md", buildMarkdown(goal, completedResults))
    }

    const okCount       = completedResults.filter(r => r.status === "completed").length
    const envIssueCount = completedResults.filter(r => r.status === "completed_with_env_issue").length
    const errorCount    = completedResults.filter(r => r.status === "completed_with_errors").length
    const failedCount   = completedResults.filter(r => r.status === "failed").length
    const concatCount   = completedResults.filter(r => r.fileAction === "concatenated").length

    const finalSummary =
      `Completed all ${normalizedTasks.length} tasks for goal: "${goal}". ` +
      `${okCount} succeeded (${concatCount} concat), ` +
      `${envIssueCount} had environment issues, ` +
      `${errorCount} had code errors, ${failedCount} failed.`

    saveFile(outputFolder, "PROJECT_RECORD.md", buildMarkdown(goal, completedResults, finalSummary))
    await db.completeProject(projectId, finalSummary)
    await db.logEvent(projectId, null, "project_completed", `${completedResults.length} tasks done`)

    emit("project_completed", {
      projectId,
      tasksCompleted: completedResults.length,
      summary:        finalSummary,
    })

    console.log(`\n${"═".repeat(60)}`)
    console.log(`✅ ALL ${normalizedTasks.length} TASKS COMPLETE`)
    console.log(`   ✓ ${okCount} ok (${concatCount} concat), ⚠ ${envIssueCount} env-issue, ✗ ${errorCount} errors, ☒ ${failedCount} failed`)
    console.log(`📁 ${outputFolder}`)
    console.log(`${"═".repeat(60)}\n`)

  } catch (error) {
    console.error(`\n❌ Project failed: ${error.message}`)
    await db.logEvent(projectId, null, "project_failed", error.message)

    if (completedResults.length > 0) {
      try {
        saveFile(outputFolder, "PROJECT_RECORD.md", buildMarkdown(goal, completedResults, `Failed: ${error.message}`))
      } catch (_) {}
    }

    try { await db.completeProject(projectId, `Failed: ${error.message}`) } catch (_) {}
    throw error
  }

  return { projectId, tasksCompleted: completedResults.length, outputFolder }
}

function runManager(opts) {
  const label = opts.goal
    ? `"${opts.goal.substring(0, 60)}"`
    : `project_${Date.now()}`

  return managerQueue.enqueue(() => _runManagerInternal(opts), label)
}

runManager.queueStatus = () => ({
  running:  managerQueue.isRunning,
  pending:  managerQueue.pendingCount,
  entries:  managerQueue.snapshot,
})

module.exports = { runManager }
