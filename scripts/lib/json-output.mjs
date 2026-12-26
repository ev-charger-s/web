/**
 * scripts/lib/json-output.mjs
 * Shared helper to serialise a processed DB object to a compact JSON file,
 * stripping null/undefined/redundant values, skipping writes when data is unchanged,
 * and maintaining public/manifest.json.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

const EMPTY_STRING_FIELDS = new Set([
  'city',
  'province',
  'postal_code',
  'street',
  'street_number',
  'operator_name',
])

const EMPTY_ARRAY_FIELDS = new Set([
  'charging_modes',
  'authentication_methods',
  'payment_methods',
])

/**
 * JSON.stringify replacer that omits null/undefined values, unused/redundant fields,
 * and empty strings/arrays for optional fields.
 * @param {string} key
 * @param {unknown} val
 */
export function replacer(key, val) {
  if (val === null || val === undefined) return undefined
  if (key === 'connector_names') return undefined
  if (key === 'operator_id' && val === 0) return undefined
  if (val === '' && EMPTY_STRING_FIELDS.has(key)) return undefined
  if (Array.isArray(val) && val.length === 0 && EMPTY_ARRAY_FIELDS.has(key)) return undefined
  return val
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex')
}

function updateManifest(targetDir, sourceKey, generatedAt) {
  if (!sourceKey || !generatedAt) return
  const manifestPath = path.join(targetDir, 'manifest.json')
  let manifest = {}
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch {
      manifest = {}
    }
  }
  if (manifest[sourceKey] === generatedAt) return
  manifest[sourceKey] = generatedAt
  const sorted = Object.fromEntries(
    Object.keys(manifest).sort().map((k) => [k, manifest[k]])
  )
  fs.writeFileSync(manifestPath, JSON.stringify(sorted, null, 2) + '\n')
}

/**
 * Write a processed database object to `<OUTPUT_DIR || outputDir>/<filename>`.
 * Skips rewriting the file if the serialized content (excluding `generated_at`)
 * is identical to the existing file on disk.
 * @param {string}  outputDir  Absolute path to the default output directory (public/).
 * @param {string}  filename   Output filename, e.g. 'ndw.db.json'.
 * @param {object}  data       The object to serialise.
 * @param {{ sourceKey?: string }} [opts]
 * @returns {{ outputFile: string, written: boolean, generatedAt: string }}
 */
export function writeDbJson(outputDir, filename, data, opts = {}) {
  const targetDir = process.env.OUTPUT_DIR || outputDir
  fs.mkdirSync(targetDir, { recursive: true })
  const outputFile = path.join(targetDir, filename)

  const payloadWithoutTimestamp = { ...data }
  delete payloadWithoutTimestamp.generated_at

  const newBodyHash = sha256(JSON.stringify(payloadWithoutTimestamp, replacer))

  if (fs.existsSync(outputFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(outputFile, 'utf8'))
      const existingGeneratedAt = existing.generated_at
      delete existing.generated_at
      const existingBodyHash = sha256(JSON.stringify(existing, replacer))
      if (existingBodyHash === newBodyHash && existingGeneratedAt) {
        updateManifest(targetDir, opts.sourceKey, existingGeneratedAt)
        console.log(`No data changes for ${filename}, skipping write.`)
        return { outputFile, written: false, generatedAt: existingGeneratedAt }
      }
    } catch {
      // Fall through and rewrite if existing file cannot be parsed
    }
  }

  const generatedAt = data.generated_at || new Date().toISOString()
  const finalPayload = { ...payloadWithoutTimestamp, generated_at: generatedAt }
  fs.writeFileSync(outputFile, JSON.stringify(finalPayload, replacer))
  updateManifest(targetDir, opts.sourceKey, generatedAt)

  const sizeMB = (fs.statSync(outputFile).size / 1024 / 1024).toFixed(2)
  const count = Array.isArray(finalPayload.stations) ? finalPayload.stations.length : '?'
  console.log(`Done! Output: ${outputFile} (${sizeMB} MB, ${count} stations)`)
  return { outputFile, written: true, generatedAt }
}
