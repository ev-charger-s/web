/**
 * scripts/lib/download.mjs
 * Shared HTTP download utilities for fetch scripts.
 */

import fs from 'fs'
import https from 'https'
import zlib from 'zlib'

const UA = { 'User-Agent': 'ev-charger-map/1.0' }
const MAX_REDIRECTS = 5
const TIMEOUT_MS = 30000

function resolveRedirect(location, baseUrl) {
  return location.startsWith('http') ? location : new URL(location, baseUrl).toString()
}

function cleanupFile(file, dest) {
  file.close()
  if (fs.existsSync(dest)) {
    try { fs.unlinkSync(dest) } catch { /* ignore */ }
  }
}

/**
 * Download a URL to a local file with redirect following, timeout, and progress reporting.
 * @param {string} url
 * @param {string} dest  Local file path to write to.
 * @param {number} [redirects=0]
 * @returns {Promise<void>}
 */
export function downloadFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects (>${MAX_REDIRECTS}) for ${url}`))
    }
    const file = fs.createWriteStream(dest)
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanupFile(file, dest)
      reject(err)
    }

    const req = https.get(url, { headers: UA }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        settled = true
        cleanupFile(file, dest)
        res.resume()
        const nextUrl = resolveRedirect(res.headers.location, url)
        return downloadFile(nextUrl, dest, redirects + 1).then(resolve).catch(reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return fail(new Error(`HTTP ${res.statusCode} for ${url}`))
      }
      let downloaded = 0
      res.on('data', (chunk) => {
        downloaded += chunk.length
        process.stdout.write(`\r  Downloaded: ${(downloaded / 1024 / 1024).toFixed(1)} MB`)
      })
      res.on('error', fail)
      file.on('error', fail)
      res.pipe(file)
      file.on('finish', () => {
        if (settled) return
        settled = true
        file.close()
        console.log('')
        resolve()
      })
    })
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${TIMEOUT_MS}ms for ${url}`))
    })
    req.on('error', fail)
  })
}

/**
 * Download a gzip-compressed URL to a local file, decompressing on the fly.
 * @param {string} url
 * @param {string} dest  Local file path to write decompressed content to.
 * @param {number} [redirects=0]
 * @returns {Promise<void>}
 */
export function downloadAndDecompress(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects (>${MAX_REDIRECTS}) for ${url}`))
    }
    const file = fs.createWriteStream(dest)
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanupFile(file, dest)
      reject(err)
    }

    const req = https.get(url, { headers: UA }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        settled = true
        cleanupFile(file, dest)
        res.resume()
        const nextUrl = resolveRedirect(res.headers.location, url)
        return downloadAndDecompress(nextUrl, dest, redirects + 1).then(resolve).catch(reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return fail(new Error(`HTTP ${res.statusCode} for ${url}`))
      }
      let downloaded = 0
      const gunzip = zlib.createGunzip()
      res.on('data', (chunk) => {
        downloaded += chunk.length
        process.stdout.write(`\r  Downloaded (compressed): ${(downloaded / 1024 / 1024).toFixed(1)} MB`)
      })
      res.on('error', fail)
      gunzip.on('error', fail)
      file.on('error', fail)
      res.pipe(gunzip).pipe(file)
      file.on('finish', () => {
        if (settled) return
        settled = true
        file.close()
        console.log('')
        resolve()
      })
    })
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${TIMEOUT_MS}ms for ${url}`))
    })
    req.on('error', fail)
  })
}

/**
 * Perform an HTTPS GET and return the response body as a string.
 * Follows redirects automatically with a redirect limit and timeout.
 * @param {string} url
 * @param {number} [redirects=0]
 * @returns {Promise<string>}
 */
export function httpsGet(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects (>${MAX_REDIRECTS}) for ${url}`))
    }
    const req = https.get(url, { headers: UA }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        const next = resolveRedirect(res.headers.location, url)
        return httpsGet(next, redirects + 1).then(resolve).catch(reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`))
      }
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve(data))
      res.on('error', reject)
    })
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${TIMEOUT_MS}ms for ${url}`))
    })
    req.on('error', reject)
  })
}
