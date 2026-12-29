"use strict"

const fs   = require("fs")
const path = require("path")

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true if a file extension is a binary/non-text type we should skip.
 */
const BINARY_EXTENSIONS = new Set([
  "png","jpg","jpeg","gif","bmp","ico","webp","svg",
  "mp3","mp4","wav","ogg","flac","avi","mov","mkv",
  "zip","tar","gz","rar","7z","bz2",
  "pdf","doc","docx","xls","xlsx","ppt","pptx",
  "exe","dll","so","dylib","bin","out","class","jar",
  "woff","woff2","ttf","otf","eot",
  "db","sqlite","sqlite3",
])

function isBinary(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace(".", "")
  return BINARY_EXTENSIONS.has(ext)
}

/**
 * Guess a single "dominant" extension from a list of file paths.
 * Priority: most frequent extension among the inputs.
 * Falls back to "txt" if nothing useful is found.
 */
function dominantExtension(filePaths) {
  const freq = {}
  for (const fp of filePaths) {
    const ext = path.extname(fp).toLowerCase().replace(".", "")
    if (ext) freq[ext] = (freq[ext] || 0) + 1
  }
  if (!Object.keys(freq).length) return "txt"
  return Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0]
}

/**
 * Build a separator comment appropriate for the file type.
 *
 * Supported comment styles:
 *   hash   → Python, Ruby, Shell, R, YAML, TOML, Perl, Lua (--), etc.
 *   slash  → JS, TS, Java, C, C++, Go, Rust, Swift, Kotlin, Dart, PHP, ...
 *   dash   → SQL, Haskell, Ada, Lua
 *   xml    → HTML, XML, SVG
 *   semi   → Assembly, Lisp, Clojure, Racket
 *   plain  → CSV, TXT, JSON (no comment syntax — use a blank-line separator)
 */
const COMMENT_STYLES = {
  // Hash-comment languages
  py:       "hash", pyw: "hash", rb: "hash", sh: "hash", bash: "hash",
  zsh: "hash", fish: "hash", pl: "hash", pm: "hash", r: "hash",
  yaml: "hash", yml: "hash", toml: "hash", ini: "hash", cfg: "hash",
  conf: "hash", env: "hash", gitignore: "hash", dockerfile: "hash",
  makefile: "hash", mk: "hash", cr: "hash", nim: "hash", elixir: "hash",
  ex: "hash", exs: "hash", coffee: "hash", jl: "hash",

  // Slash-comment languages
  js: "slash", mjs: "slash", cjs: "slash", ts: "slash", tsx: "slash",
  jsx: "slash", java: "slash", c: "slash", cpp: "slash", cc: "slash",
  cxx: "slash", h: "slash", hpp: "slash", cs: "slash", go: "slash",
  rs: "slash", swift: "slash", kt: "slash", kts: "slash", dart: "slash",
  php: "slash", scala: "slash", groovy: "slash", d: "slash", v: "slash",
  zig: "slash", css: "slash", scss: "slash", less: "slash",

  // Double-dash comment languages
  sql: "dash", hs: "dash", lhs: "dash", lua: "dash", ada: "dash",
  adb: "dash", ads: "dash", vhd: "dash", vhdl: "dash", f90: "dash",
  f95: "dash", f: "dash",

  // XML/HTML comment
  html: "xml", htm: "xml", xml: "xml", svg: "xml", xsl: "xml",
  xslt: "xml", xhtml: "xml",

  // Semicolon comment (Lisp family / Assembly)
  lisp: "semi", cl: "semi", clj: "semi", cljs: "semi", cljc: "semi",
  rkt: "semi", scm: "semi", asm: "semi", s: "semi",

  // Percent comment (Erlang, Matlab, LaTeX)
  erl: "percent", hrl: "percent", escript: "percent",
  m: "percent", mat: "percent", tex: "percent", latex: "percent",

  // No comment syntax — blank line padding only
  json: "plain", jsonc: "plain", csv: "plain", tsv: "plain",
  txt: "plain", md: "plain", mdx: "plain", log: "plain",
  graphql: "plain", gql: "plain",
}

function buildSeparator(ext, fileIndex, totalFiles, filePath, options = {}) {
  const style      = COMMENT_STYLES[ext] || "plain"
  const label      = options.noLabels ? "" :
    `  FILE ${fileIndex + 1}/${totalFiles}: ${path.basename(filePath)}  `
  const lineLen    = Math.max(60, label.length + 10)
  const blankLines = options.blankLinesBetween ?? 2

  const blank = "\n".repeat(blankLines)

  if (style === "plain") {
    if (fileIndex === 0) return ""
    // For plain files (JSON, CSV, etc.) just use blank lines — no comment
    return blank
  }

  const pad = (char, n) => char.repeat(n)

  let line1, line2, line3

  switch (style) {
    case "hash": {
      const bar = pad("─", lineLen)
      line1 = `# ${bar}`
      line2 = label ? `#${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}` : null
      line3 = `# ${bar}`
      break
    }
    case "slash": {
      const bar = pad("─", lineLen)
      line1 = `// ${bar}`
      line2 = label ? `//${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}` : null
      line3 = `// ${bar}`
      break
    }
    case "dash": {
      const bar = pad("─", lineLen)
      line1 = `-- ${bar}`
      line2 = label ? `--${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}` : null
      line3 = `-- ${bar}`
      break
    }
    case "xml": {
      line1 = `<!-- ${"─".repeat(lineLen)} -->`
      line2 = label ? `<!--${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}-->` : null
      line3 = `<!-- ${"─".repeat(lineLen)} -->`
      break
    }
    case "semi": {
      const bar = pad("─", lineLen)
      line1 = `;;; ${bar}`
      line2 = label ? `;;;${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}` : null
      line3 = `;;; ${bar}`
      break
    }
    case "percent": {
      const bar = pad("─", lineLen)
      line1 = `%% ${bar}`
      line2 = label ? `%%${label.padStart(Math.floor((lineLen + label.length) / 2)).padEnd(lineLen + 1)}` : null
      line3 = `%% ${bar}`
      break
    }
    default: {
      return blank
    }
  }

  const parts = fileIndex === 0 ? [] : [blank]
  parts.push(line1)
  if (line2) parts.push(line2)
  parts.push(line3)
  parts.push("")   // one blank line after the separator before code starts

  return parts.join("\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN FUNCTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * concatenateFiles(inputPaths, outputPath, options)
 *
 * Reads each file in `inputPaths` (in order), concatenates their text content
 * separated by language-aware comment banners, and writes the result to
 * `outputPath`.
 *
 * @param {string[]}  inputPaths              - Ordered array of file paths to merge.
 * @param {string}    outputPath              - Where to write the final file.
 *                                              If omitted, auto-generated next to the first input file.
 * @param {object}    [options]
 * @param {boolean}   [options.noLabels]      - Omit file-name labels in separators.      default: false
 * @param {boolean}   [options.skipBinary]    - Skip binary files silently.               default: true
 * @param {boolean}   [options.skipMissing]   - Skip missing files instead of throwing.   default: false
 * @param {boolean}   [options.stripTrailing] - Strip trailing whitespace per line.        default: false
 * @param {boolean}   [options.addNewline]    - Ensure each chunk ends with a newline.     default: true
 * @param {number}    [options.blankLinesBetween] - Blank lines between sections.          default: 2
 * @param {string}    [options.encoding]      - File encoding.                             default: "utf8"
 * @param {string}    [options.outputName]    - Override the output filename stem.
 *
 * @returns {{ outputPath: string, filesWritten: number, filesSkipped: string[], totalBytes: number }}
 */
function concatenateFiles(inputPaths, outputPath = null, options = {}) {
  const {
    noLabels          = false,
    skipBinary        = true,
    skipMissing       = false,
    stripTrailing     = false,
    addNewline        = true,
    blankLinesBetween = 2,
    encoding          = "utf8",
    outputName        = null,
  } = options

  // ── Validate inputs ────────────────────────────────────────────────────────
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error("concatenateFiles: inputPaths must be a non-empty array.")
  }

  const resolvedInputs = inputPaths
    .map(p => (typeof p === "string" ? p.trim() : ""))
    .filter(Boolean)
    .map(p => path.resolve(p))

  if (!resolvedInputs.length) {
    throw new Error("concatenateFiles: no valid paths provided.")
  }

  // ── Determine output path ──────────────────────────────────────────────────
  let resolvedOutput
  if (outputPath) {
    resolvedOutput = path.resolve(outputPath)
  } else {
    const firstDir = path.dirname(resolvedInputs[0])
    const ext      = dominantExtension(resolvedInputs)
    const stem     = outputName || "final_file"
    resolvedOutput = path.join(firstDir, `${stem}.${ext}`)
  }

  // Prevent accidental self-overwrite
  if (resolvedInputs.includes(resolvedOutput)) {
    throw new Error(
      `concatenateFiles: output path "${resolvedOutput}" is also listed as an input. ` +
      `Choose a different output name.`
    )
  }

  // Ensure output directory exists
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true })

  // ── Determine separator style from output extension ────────────────────────
  const outExt = path.extname(resolvedOutput).toLowerCase().replace(".", "")

  // ── Process files ──────────────────────────────────────────────────────────
  const skipped      = []
  const chunks       = []
  let   writtenCount = 0

  for (let i = 0; i < resolvedInputs.length; i++) {
    const fp = resolvedInputs[i]

    // Missing file
    if (!fs.existsSync(fp)) {
      if (skipMissing) {
        console.warn(`⚠️  Skipping missing file: ${fp}`)
        skipped.push(fp)
        continue
      }
      throw new Error(`concatenateFiles: file not found: ${fp}`)
    }

    // Binary check
    if (skipBinary && isBinary(fp)) {
      console.warn(`⚠️  Skipping binary file: ${fp}`)
      skipped.push(fp)
      continue
    }

    // Read content
    let content
    try {
      content = fs.readFileSync(fp, encoding)
    } catch (err) {
      if (skipMissing) {
        console.warn(`⚠️  Could not read ${fp}: ${err.message}`)
        skipped.push(fp)
        continue
      }
      throw new Error(`concatenateFiles: cannot read "${fp}": ${err.message}`)
    }

    // Strip trailing whitespace per line if requested
    if (stripTrailing) {
      content = content.split("\n").map(l => l.trimEnd()).join("\n")
    }

    // Ensure content ends with a single newline
    if (addNewline && !content.endsWith("\n")) {
      content += "\n"
    }

    // Build separator
    const separator = buildSeparator(
      outExt,
      writtenCount,              // use writtenCount so skipped files don't shift numbering
      resolvedInputs.length,
      fp,
      { noLabels, blankLinesBetween }
    )

    chunks.push(separator + content)
    writtenCount++

    console.log(
      `✅ [${writtenCount}/${resolvedInputs.length}] Added: ${path.basename(fp)} ` +
      `(${content.length.toLocaleString()} chars)`
    )
  }

  if (writtenCount === 0) {
    throw new Error("concatenateFiles: no readable files were found — nothing written.")
  }

  // ── Write output ────────────────────────────────────────────────────────────
  const finalContent = chunks.join("")
  fs.writeFileSync(resolvedOutput, finalContent, encoding)

  const stats = fs.statSync(resolvedOutput)
  console.log(`\n📄 Concatenated file written: ${resolvedOutput}`)
  console.log(`   Files merged : ${writtenCount}`)
  console.log(`   Files skipped: ${skipped.length}`)
  console.log(`   Total size   : ${stats.size.toLocaleString()} bytes`)

  return {
    outputPath:   resolvedOutput,
    filesWritten: writtenCount,
    filesSkipped: skipped,
    totalBytes:   stats.size,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI  — node concatenate_files.js file1.py file2.py [file3.py ...] [--out=final.py]
// ─────────────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const rawArgs = process.argv.slice(2)

  if (!rawArgs.length) {
    console.error(
      "Usage: node concatenate_files.js <file1> <file2> [...] [options]\n\n" +
      "Options:\n" +
      "  --out=<path>            Output file path (default: final_file.<ext>)\n" +
      "  --name=<stem>           Output filename stem without extension\n" +
      "  --no-labels             Omit file-name banners in separators\n" +
      "  --skip-missing          Skip missing files instead of throwing\n" +
      "  --skip-binary           Skip binary files (default: on)\n" +
      "  --strip-trailing        Strip trailing whitespace from each line\n" +
      "  --blank-lines=<n>       Blank lines between sections (default: 2)\n" +
      "  --encoding=<enc>        File encoding (default: utf8)\n"
    )
    process.exit(1)
  }

  const files   = []
  const opts    = {}
  let   outPath = null

  for (const arg of rawArgs) {
    if (arg.startsWith("--out="))          { outPath                   = arg.slice(6) }
    else if (arg.startsWith("--name="))    { opts.outputName            = arg.slice(7) }
    else if (arg === "--no-labels")        { opts.noLabels              = true }
    else if (arg === "--skip-missing")     { opts.skipMissing           = true }
    else if (arg === "--no-skip-binary")   { opts.skipBinary            = false }
    else if (arg === "--strip-trailing")   { opts.stripTrailing         = true }
    else if (arg.startsWith("--blank-lines=")) { opts.blankLinesBetween = parseInt(arg.slice(14)) || 2 }
    else if (arg.startsWith("--encoding="))    { opts.encoding          = arg.slice(11) }
    else if (!arg.startsWith("--"))        { files.push(arg) }
  }

  if (files.length < 2) {
    console.error("Error: provide at least 2 input files.")
    process.exit(1)
  }

  try {
    const result = concatenateFiles(files, outPath, opts)
    console.log(`\n✅ Done → ${result.outputPath}`)
  } catch (err) {
    console.error(`\n❌ ${err.message}`)
    process.exit(1)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
module.exports = { concatenateFiles }
