#!/usr/bin/env node
/**
 * scripts/fetch-ocm.mjs
 *
 * Fetches European EV charging stations from OpenChargeMap (CC BY 4.0)
 * for countries NOT covered by official NAP registries (PL, DE, FR, NL, BE).
 *
 * Requires OCM_API_KEY env var.
 *
 * Usage:
 *   OCM_API_KEY=... node scripts/fetch-ocm.mjs [--countries=AT,CZ] [--optional]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.join(__dirname, '..', 'data', 'ocm')

export const OFFICIAL_NAP_COUNTRIES = new Set(['PL', 'DE', 'FR', 'NL', 'BE'])

export const DEFAULT_OCM_COUNTRIES = [
  'AT', 'CH', 'CZ', 'SK', 'ES', 'IT', 'PT', 'GB', 'IE',
  'SE', 'NO', 'DK', 'FI', 'HU', 'HR', 'SI', 'LU',
  'RO', 'BG', 'GR', 'LT', 'LV', 'EE',
]

function parseArgs(argv) {
  const optional = argv.includes('--optional')
  let countries = DEFAULT_OCM_COUNTRIES
  for (const arg of argv) {
    if (arg.startsWith('--countries=')) {
      countries = arg
        .slice('--countries='.length)
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter((c) => /^[A-Z]{2}$/.test(c))
    }
  }
  return { optional, countries }
}

async function fetchCountry(code, apiKey) {
  const url =
    `https://api.openchargemap.io/v3/poi/?output=json&countrycode=${code}` +
    `&compact=true&verbose=false&maxresults=100000`
  const res = await fetch(url, {
    headers: {
      'X-API-Key': apiKey,
      'User-Agent': 'ev-charger-s-etl/1.0 (+https://chargers.mobulum.com)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching OCM ${code}`)
  }
  const text = await res.text()
  const parsed = JSON.parse(text)
  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected OCM response format for ${code}`)
  }
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const outPath = path.join(OUT_DIR, `${code.toLowerCase()}.json`)
  fs.writeFileSync(outPath, JSON.stringify(parsed))
  console.log(`[ocm:${code.toLowerCase()}] saved ${parsed.length} POIs -> ${outPath}`)
}

async function main() {
  const { optional, countries } = parseArgs(process.argv.slice(2))
  const apiKey = process.env.OCM_API_KEY?.trim()

  if (!apiKey) {
    const msg = 'OCM_API_KEY is not set. Register a free key at https://openchargemap.org/site/develop/api'
    if (optional) {
      console.log(`ℹ  ${msg} — skipping OpenChargeMap fetch.`)
      return
    }
    console.error(`Error: ${msg}`)
    process.exit(1)
  }

  const filtered = countries.filter((code) => {
    if (OFFICIAL_NAP_COUNTRIES.has(code)) {
      console.log(`Skipping ${code}: covered by official NAP registry.`)
      return false
    }
    return true
  })

  const failures = []
  for (const code of filtered) {
    try {
      await fetchCountry(code, apiKey)
    } catch (err) {
      console.error(`✗ [ocm:${code.toLowerCase()}] FAILED: ${err.message}`)
      failures.push(`${code}: ${err.message}`)
    }
  }

  if (failures.length > 0) {
    console.error(`OpenChargeMap fetch finished with ${failures.length} error(s).`)
    process.exit(1)
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
