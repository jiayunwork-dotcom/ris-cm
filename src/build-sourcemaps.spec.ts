/// <reference types="node" />
import { spawn, type ChildProcess } from "node:child_process"
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import { gunzipSync, inflateRawSync } from "node:zlib"
import { SourceMapConsumer } from "source-map-js"
import { afterEach, describe, expect, test } from "vitest"

// The jsdom test environment replaces the global `URL` with its DOM variant,
// which rejects file: URLs, so the repository root comes from cwd instead.
const repoRoot = process.cwd()
const viteBin = join(repoRoot, "node_modules", "vite", "bin", "vite.js")
const distDir = join(repoRoot, "dist")
const indexHtmlPath = join(repoRoot, "index.html")
// Pin the loopback address: Vite otherwise prefers IPv6 here while the Sentry
// stand-in listens on IPv4.
const loopback = "127.0.0.1"

type RecordedRequest = {
  method: string
  url: string
  contentType: string
}

type MultipartFile = {
  field: string
  filename: string | null
  body: Buffer
}

/**
 * Minimal stand-in for a Sentry server. Records every request and answers the
 * release, chunk-upload and artifact-bundle endpoints the Sentry CLI uses.
 * Answering the first assemble call with `not_found` plus the missing chunk
 * checksums makes the CLI actually POST the artifact bundle, mirroring a real
 * Sentry instance.
 */
class SentryStandIn {
  private readonly server: Server
  readonly requests: RecordedRequest[] = []
  readonly multipartFiles: MultipartFile[] = []
  private readonly assembled = new Set<string>()
  private port = 0

  private constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        const body = Buffer.concat(chunks)
        this.requests.push({
          method: req.method ?? "GET",
          url: req.url ?? "",
          contentType: req.headers["content-type"] ?? "",
        })

        const contentType = req.headers["content-type"] ?? ""
        if (contentType.includes("multipart/form-data")) {
          const boundary = contentType.split("boundary=")[1]
          if (boundary) this.captureMultipart(body, boundary)
        }

        res.setHeader("Content-Type", "application/json")
        if (req.url?.includes("/chunk-upload/")) {
          res.end(
            JSON.stringify({
              url: `http://${req.headers.host}${req.url}`,
              chunkSize: 8_388_608,
              chunksPerRequest: 64,
              maxRequestSize: 33_554_432,
              concurrency: 8,
              hashAlgorithm: "sha1",
              compression: ["gzip"],
            }),
          )
        } else if (req.url?.includes("/artifactbundle/assemble/")) {
          const payload = JSON.parse(body.toString("utf8") || "{}")
          if (this.assembled.has(payload.checksum)) {
            res.end(JSON.stringify({ state: "ok", missingChunks: [] }))
          } else {
            this.assembled.add(payload.checksum)
            res.end(
              JSON.stringify({
                state: "not_found",
                missingChunks: payload.chunks ?? [],
              }),
            )
          }
        } else if (req.url?.includes("/files/difs/assemble/")) {
          res.end(JSON.stringify({ state: "ok", missingChunks: [] }))
        } else if (req.url?.includes("/releases/")) {
          res.end(JSON.stringify({ version: "test-release" }))
        } else {
          res.end(JSON.stringify({ ok: true }))
        }
      })
    })
  }

  static start(): Promise<{ standIn: SentryStandIn; url: string }> {
    const standIn = new SentryStandIn()
    return new Promise((resolve) => {
      standIn.server.listen(0, "127.0.0.1", () => {
        standIn.port = (standIn.server.address() as { port: number }).port
        resolve({ standIn, url: `http://${loopback}:${standIn.port}` })
      })
    })
  }

  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()))
    })
  }

  private captureMultipart(body: Buffer, boundary: string) {
    for (const part of body.toString("latin1").split(`--${boundary}`)) {
      const match = part.match(/name="([^"]+)"(?:;\s*filename="([^"]*)")?/)
      if (!match) continue
      const bodyStart = part.indexOf("\r\n\r\n")
      const partBody = part.slice(bodyStart + 4).replace(/\r\n$/, "")
      this.multipartFiles.push({
        field: match[1],
        filename: match[2] ?? null,
        body: Buffer.from(partBody, "latin1"),
      })
    }
  }
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", (data) => (output += data.toString()))
    child.stderr.on("data", (data) => (output += data.toString()))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, output }))
  })
}

async function waitForHttp(port: number): Promise<void> {
  const deadline = Date.now() + 30_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${loopback}:${port}/`)
      if (response.ok || response.status === 404) return
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`Server on port ${port} did not start: ${String(lastError)}`)
}

function startVite(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(process.execPath, args, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
}

async function stopServer(child: ChildProcess): Promise<void> {
  child.kill("SIGTERM")
  await new Promise((resolve) => child.on("close", resolve))
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(dir, entry.name)
      return entry.isDirectory() ? listFiles(fullPath) : fullPath
    }),
  )
  return files.flat()
}

async function snapshot(dir: string): Promise<Record<string, number>> {
  const result: Record<string, number> = {}
  for (const file of await listFiles(dir)) {
    result[file] = (await stat(file)).size
  }
  return result
}

async function assertPublicOutputIsMapFree(): Promise<void> {
  const files = await listFiles(distDir)
  expect(files.some((file) => file.endsWith(".map"))).toBe(false)
  const textFiles = files.filter((file) => /\.(js|css|html)$/.test(file))
  const contents = await Promise.all(
    textFiles.map((file) => readFile(file, "utf8")),
  )
  for (const content of contents) {
    expect(content).not.toContain("sourceMappingURL")
    expect(content).not.toContain("application/json;base64")
  }
}

type ArchiveEntry = { name: string; data: Buffer }

/**
 * Minimal reader for the Sentry CLI's artifact bundle. The CLI writes its own
 * SYSB container: an 8-byte header (`SYSB` + version) followed by ZIP local
 * file header style entries (stored or raw-deflated).
 */
function parseArchiveEntries(buffer: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = []
  let offset = buffer.toString("latin1", 0, 4) === "SYSB" ? 8 : 0
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x04034b50) break
    const compressionMethod = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const fileNameLength = buffer.readUInt16LE(offset + 26)
    const extraFieldLength = buffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buffer
      .slice(nameStart, nameStart + fileNameLength)
      .toString("utf8")
    const dataStart = nameStart + fileNameLength + extraFieldLength
    const compressedData = buffer.slice(dataStart, dataStart + compressedSize)
    const data =
      compressionMethod === 0 ? compressedData : inflateRawSync(compressedData)
    if (!name.endsWith("/")) entries.push({ name, data })
    offset = dataStart + compressedSize
  }
  return entries
}

async function expectSuccessfulBuild(env: NodeJS.ProcessEnv): Promise<void> {
  const { code, output } = await run(process.execPath, [viteBin, "build"], env)
  if (code !== 0) {
    throw new Error(`vite build failed with code ${code}:\n${output}`)
  }
}

describe("production build source map handling", () => {
  test("builds without Sentry upload configuration and ships no maps", async () => {
    await expectSuccessfulBuild({
      SENTRY_AUTH_TOKEN: "",
      SENTRY_URL: "",
      SENTRY_RELEASE: "",
    })

    await assertPublicOutputIsMapFree()

    const indexHtml = await readFile(join(distDir, "index.html"), "utf8")
    const referencedAssets = [
      ...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
    ].map((match) => match[1])
    expect(referencedAssets.length).toBeGreaterThan(0)
    for (const asset of referencedAssets) {
      await expect(
        stat(join(distDir, asset.replace(/^\//, ""))),
      ).resolves.toBeTruthy()
    }
  }, 60_000)

  test("uploads maps to a local Sentry stand-in that can symbolicate shipped code", async () => {
    const { standIn, url } = await SentryStandIn.start()
    try {
      await expectSuccessfulBuild({
        SENTRY_AUTH_TOKEN: "test-token",
        SENTRY_URL: url,
        SENTRY_RELEASE: "test-release",
      })
      await assertPublicOutputIsMapFree()

      const chunkUpload = standIn.requests.find(
        (request) =>
          request.method === "POST" && request.url.includes("/chunk-upload/"),
      )
      expect(chunkUpload).toBeDefined()

      const bundleUpload = standIn.multipartFiles.find(
        (file) => file.field === "file_gzip" || file.field === "file",
      )
      expect(bundleUpload).toBeDefined()

      const entries = parseArchiveEntries(gunzipSync(bundleUpload!.body))
      const mapEntries = entries.filter((entry) =>
        entry.name.endsWith(".js.map"),
      )
      expect(mapEntries.length).toBeGreaterThan(0)

      const appMap = mapEntries
        .map((entry) => JSON.parse(entry.data.toString("utf8")))
        .find((map) =>
          (map.sources as string[]).some(
            (source) =>
              source.includes("src/") && !source.includes("node_modules"),
          ),
        )
      expect(appMap).toBeDefined()

      // The shipped bundle's mappings resolve back to in-repo files with
      // concrete line and column information.
      const consumer = await new SourceMapConsumer(appMap)
      const appMapping: {
        generatedLine: number
        generatedColumn: number
        originalLine: number
        originalColumn: number
        source: string
      }[] = []
      consumer.eachMapping((mapping) => {
        if (
          mapping.source &&
          mapping.source.includes("src/") &&
          !mapping.source.includes("node_modules") &&
          mapping.originalLine != null
        ) {
          appMapping.push({
            generatedLine: mapping.generatedLine,
            generatedColumn: mapping.generatedColumn,
            originalLine: mapping.originalLine,
            originalColumn: mapping.originalColumn!,
            source: mapping.source,
          })
        }
      })
      expect(appMapping.length).toBeGreaterThan(0)

      // Round-trip: a generated position from the shipped bundle maps back
      // to its repository file, line and column.
      const sample = appMapping[0]
      const original = consumer.originalPositionFor({
        line: sample.generatedLine,
        column: sample.generatedColumn,
      })
      expect(original.source).toBe(sample.source)
      expect(original.line).toBe(sample.originalLine)
      expect(original.column).toBe(sample.originalColumn)
    } finally {
      await standIn.stop()
    }
  }, 90_000)
})

describe("vite preview and dev server", () => {
  const movedDistRoot = join(tmpdir(), `ris-cm-dist-moved-${process.pid}`)
  let originalIndexHtml = ""

  afterEach(async () => {
    if (originalIndexHtml) {
      await writeFile(indexHtmlPath, originalIndexHtml)
      originalIndexHtml = ""
    }
    if (await stat(movedDistRoot).catch(() => undefined)) {
      await rm(distDir, { recursive: true, force: true })
      await run("mv", [join(movedDistRoot, "dist"), distDir])
      await rm(movedDistRoot, { recursive: true, force: true })
    }
  })

  test("preview serves the existing dist unchanged and exposes no maps", async () => {
    const before = await snapshot(distDir)
    originalIndexHtml = await readFile(indexHtmlPath, "utf8")
    const marker = `<!-- serve-regression-marker-${Date.now()} -->`
    await writeFile(indexHtmlPath, originalIndexHtml + marker)

    const port = 5210
    const child = startVite([
      viteBin,
      "preview",
      "--host",
      loopback,
      "--port",
      String(port),
      "--strictPort",
    ])
    try {
      await waitForHttp(port)
      const html = await (await fetch(`http://${loopback}:${port}/`)).text()
      expect(html).not.toContain(marker)

      const assets = [
        ...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
      ].map((match) => match[1])
      expect(assets.length).toBeGreaterThan(0)
      for (const asset of assets) {
        const response = await fetch(`http://${loopback}:${port}${asset}`)
        expect(response.status).toBe(200)
        const mapResponse = await fetch(
          `http://${loopback}:${port}${asset}.map`,
        )
        expect(mapResponse.status).toBe(404)
      }
      const textAssets = assets.filter(
        (asset) => asset.endsWith(".js") || asset.endsWith(".css"),
      )
      const servedTexts = await Promise.all(
        textAssets.map((asset) =>
          fetch(`http://${loopback}:${port}${asset}`).then((response) =>
            response.text(),
          ),
        ),
      )
      for (const text of servedTexts) {
        expect(text).not.toContain("sourceMappingURL")
      }
    } finally {
      await stopServer(child)
    }

    expect(await snapshot(distDir)).toEqual(before)
  }, 60_000)

  test("dev server is used when dist is absent and never exposes maps", async () => {
    await rm(movedDistRoot, { recursive: true, force: true })
    await run("mkdir", ["-p", movedDistRoot])
    await run("mv", [distDir, join(movedDistRoot, "dist")])

    const port = 5211
    const child = startVite([
      viteBin,
      "--host",
      loopback,
      "--port",
      String(port),
      "--strictPort",
    ])
    try {
      await waitForHttp(port)
      const modules = [
        "/src/main.ts",
        "/src/App.vue",
        "/src/components/SearchForm.vue",
        "/src/styles/global.css",
      ]
      for (const modulePath of modules) {
        const response = await fetch(`http://${loopback}:${port}${modulePath}`)
        expect(response.status).toBe(200)
        expect(await response.text()).not.toContain("sourceMappingURL")
        const mapResponse = await fetch(
          `http://${loopback}:${port}${modulePath}.map`,
        )
        expect(mapResponse.status).toBe(404)
      }
    } finally {
      await stopServer(child)
    }

    // Previewing from sources must not create a dist directory.
    await expect(stat(distDir)).rejects.toBeTruthy()
  }, 60_000)

  test("preview never contacts Sentry even when upload env is configured", async () => {
    const { standIn, url } = await SentryStandIn.start()
    const port = 5212
    const child = startVite(
      [
        viteBin,
        "preview",
        "--host",
        loopback,
        "--port",
        String(port),
        "--strictPort",
      ],
      { SENTRY_AUTH_TOKEN: "test-token", SENTRY_URL: url },
    )
    try {
      await waitForHttp(port)
      const html = await (await fetch(`http://${loopback}:${port}/`)).text()
      const asset = html.match(/\/assets\/[^"]+\.js/)
      expect(asset).not.toBeNull()
      await fetch(`http://${loopback}:${port}${asset![0]}`)
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(standIn.requests).toHaveLength(0)
    } finally {
      await stopServer(child)
      await standIn.stop()
    }
  }, 60_000)
})
