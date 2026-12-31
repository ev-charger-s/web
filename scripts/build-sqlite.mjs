#!/usr/bin/env node
/**
 * scripts/build-sqlite.mjs
 *
 * Zero-dependency Node 24 builder that compiles country *.db.json files into
 * per-country gzipped SQLite + R-Tree offline packs and a mobile manifest.json.
 *
 * Usage:
 *   node scripts/build-sqlite.mjs [--in public] [--out dist/mobile]
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { computeConnectorMask } from './lib/connector-mask.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_IN = path.join(__dirname, '..', 'public')
const DEFAULT_OUT = path.join(__dirname, '..', 'dist', 'mobile')

export const OFFICIAL_NAP_SOURCES = Object.freeze({
  'eipa.db.json': { code: 'pl', name: 'Poland', registry: 'EIPA', hasLiveStatus: true },
  'bnetza.db.json': { code: 'de', name: 'Germany', registry: 'BNetzA', hasLiveStatus: false },
  'irve.db.json': { code: 'fr', name: 'France', registry: 'IRVE', hasLiveStatus: false },
  'ndw.db.json': { code: 'nl', name: 'Netherlands', registry: 'NDW', hasLiveStatus: false },
  'beev.db.json': { code: 'be', name: 'Belgium', registry: 'BEEV', hasLiveStatus: false },
})

export const OFFICIAL_COUNTRY_CODES = new Set(
  Object.values(OFFICIAL_NAP_SOURCES).map((s) => s.code)
)

export const COUNTRY_NAMES = Object.freeze({
  pl: 'Poland',
  de: 'Germany',
  fr: 'France',
  nl: 'Netherlands',
  be: 'Belgium',
  at: 'Austria',
  ch: 'Switzerland',
  cz: 'Czechia',
  sk: 'Slovakia',
  es: 'Spain',
  it: 'Italy',
  pt: 'Portugal',
  gb: 'United Kingdom',
  ie: 'Ireland',
  se: 'Sweden',
  no: 'Norway',
  dk: 'Denmark',
  fi: 'Finland',
  hu: 'Hungary',
  hr: 'Croatia',
  si: 'Slovenia',
  lu: 'Luxembourg',
  ro: 'Romania',
  bg: 'Bulgaria',
  gr: 'Greece',
  lt: 'Lithuania',
  lv: 'Latvia',
  ee: 'Estonia',
})

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function compactPoints(points) {
  if (!Array.isArray(points)) return []
  return points.map((pt) => {
    const out = {
      id: pt.id ?? 0,
      c: Array.isArray(pt.connectors)
        ? pt.connectors.map((conn) => {
            const kw = conn.max_power_kw ?? conn.power_kw
            const entry = { i: conn.interface_id }
            if (typeof kw === 'number' && kw > 0) entry.kw = kw
            return entry
          })
        : [],
    }
    if (pt.name) out.n = pt.name
    if (pt.status) out.s = pt.status
    if (pt.price) out.p = pt.price
    if (pt.price_details) out.pd = pt.price_details
    return out
  })
}

/**
 * Discover country JSON files in inputDir, strictly preventing OCM packs from
 * shadowing official NAP registries.
 * @param {string} inputDir
 */
export function discoverCountryFiles(inputDir) {
  if (!fs.existsSync(inputDir)) return []
  const files = fs.readdirSync(inputDir).sort()
  const discovered = []

  for (const file of files) {
    if (OFFICIAL_NAP_SOURCES[file]) {
      discovered.push({
        file,
        fullPath: path.join(inputDir, file),
        ...OFFICIAL_NAP_SOURCES[file],
      })
      continue
    }

    const ocmMatch = /^ocm-([a-z]{2})\.db\.json$/.exec(file)
    if (!ocmMatch) continue
    const code = ocmMatch[1]
    if (OFFICIAL_COUNTRY_CODES.has(code)) {
      console.warn(`Skipping ${file}: country '${code}' is covered by an official NAP registry.`)
      continue
    }
    discovered.push({
      file,
      fullPath: path.join(inputDir, file),
      code,
      name: COUNTRY_NAMES[code] || code.toUpperCase(),
      registry: 'OpenChargeMap',
      hasLiveStatus: false,
    })
  }

  return discovered.sort((a, b) => a.code.localeCompare(b.code))
}

/**
 * Build a single gzipped SQLite+R-Tree country pack.
 * @param {{ file: string, fullPath: string, code: string, name: string, registry: string, hasLiveStatus: boolean }} entry
 * @param {string} outDir
 */
export function buildCountryPack(entry, outDir) {
  const raw = JSON.parse(fs.readFileSync(entry.fullPath, 'utf8'))
  const stations = Array.isArray(raw.stations) ? raw.stations : []
  const generatedAt = raw.generated_at || new Date().toISOString()

  const tmpSqlitePath = path.join(outDir, `.tmp-${entry.code}.sqlite`)
  const gzPath = path.join(outDir, `${entry.code}.sqlite.gz`)

  if (fs.existsSync(tmpSqlitePath)) fs.unlinkSync(tmpSqlitePath)

  const db = new DatabaseSync(tmpSqlitePath)
  let minLat = Infinity
  let maxLat = -Infinity
  let minLng = Infinity
  let maxLng = -Infinity
  let inserted = 0

  try {
    db.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = OFF;

      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE stations (
        id INTEGER PRIMARY KEY,
        pool_id INTEGER,
        source TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        city TEXT,
        province TEXT,
        postal_code TEXT,
        street TEXT,
        street_number TEXT,
        operator_name TEXT,
        max_power_kw REAL NOT NULL,
        connector_mask INTEGER NOT NULL,
        connector_ids TEXT NOT NULL,
        charging_modes TEXT,
        points_count INTEGER NOT NULL,
        points_json TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE stations_rtree USING rtree(
        id, min_lng, max_lng, min_lat, max_lat
      );
    `)

    const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
    const insertStation = db.prepare(`
      INSERT OR REPLACE INTO stations (
        id, pool_id, source, lat, lng, city, province, postal_code,
        street, street_number, operator_name, max_power_kw,
        connector_mask, connector_ids, charging_modes, points_count, points_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertRtree = db.prepare(`
      INSERT OR REPLACE INTO stations_rtree (id, min_lng, max_lng, min_lat, max_lat)
      VALUES (?, ?, ?, ?, ?)
    `)

    db.exec('BEGIN TRANSACTION')
    for (const s of stations) {
      if (typeof s.id !== 'number' || !Number.isFinite(s.lat) || !Number.isFinite(s.lng)) {
        continue
      }
      const connIds = Array.isArray(s.connector_interface_ids) ? s.connector_interface_ids : []
      const mask = computeConnectorMask(connIds)
      const modes = Array.isArray(s.charging_modes) && s.charging_modes.length > 0
        ? s.charging_modes.join(',')
        : null
      const compacted = compactPoints(s.points)
      const maxPower = typeof s.max_power_kw === 'number' && Number.isFinite(s.max_power_kw)
        ? s.max_power_kw
        : 0

      insertStation.run(
        s.id,
        typeof s.pool_id === 'number' ? s.pool_id : null,
        s.source || entry.code,
        s.lat,
        s.lng,
        s.city || null,
        s.province || null,
        s.postal_code || null,
        s.street || null,
        s.street_number || null,
        s.operator_name || null,
        maxPower,
        mask,
        connIds.join(','),
        modes,
        compacted.length,
        JSON.stringify(compacted)
      )
      insertRtree.run(s.id, s.lng, s.lng, s.lat, s.lat)

      if (s.lat < minLat) minLat = s.lat
      if (s.lat > maxLat) maxLat = s.lat
      if (s.lng < minLng) minLng = s.lng
      if (s.lng > maxLng) maxLng = s.lng
      inserted += 1
    }

    insertMeta.run('schema_version', '1')
    insertMeta.run('code', entry.code)
    insertMeta.run('name', entry.name)
    insertMeta.run('registry', entry.registry)
    insertMeta.run('has_live_status', entry.hasLiveStatus ? '1' : '0')
    insertMeta.run('generated_at', generatedAt)
    insertMeta.run('stations', String(inserted))

    db.exec('COMMIT')

    db.exec(`
      CREATE INDEX idx_stations_lat_lng ON stations(lat, lng);
      CREATE INDEX idx_stations_power ON stations(max_power_kw);
      CREATE INDEX idx_stations_city ON stations(city);
      VACUUM;
      ANALYZE;
    `)
  } finally {
    db.close()
  }

  const sqliteBuf = fs.readFileSync(tmpSqlitePath)
  const sqliteSha256 = sha256Buffer(sqliteBuf)
  const gzBuf = zlib.gzipSync(sqliteBuf, { level: 9 })
  const gzipSha256 = sha256Buffer(gzBuf)

  fs.writeFileSync(gzPath, gzBuf)
  fs.unlinkSync(tmpSqlitePath)

  const bbox = inserted > 0
    ? [
        Math.round(minLng * 1e4) / 1e4,
        Math.round(minLat * 1e4) / 1e4,
        Math.round(maxLng * 1e4) / 1e4,
        Math.round(maxLat * 1e4) / 1e4,
      ]
    : [0, 0, 0, 0]

  return {
    code: entry.code,
    name: entry.name,
    registry: entry.registry,
    has_live_status: entry.hasLiveStatus,
    generated_at: generatedAt,
    file: `${entry.code}.sqlite.gz`,
    stations: inserted,
    sqlite_bytes: sqliteBuf.length,
    gzip_bytes: gzBuf.length,
    sha256: sqliteSha256,
    gzip_sha256: gzipSha256,
    bbox,
  }
}

/**
 * Build all country packs in inputDir and write manifest.json to outDir.
 * @param {{ inDir?: string, outDir?: string }} [options]
 */
export function buildAllPacks({ inDir = DEFAULT_IN, outDir = DEFAULT_OUT } = {}) {
  fs.mkdirSync(outDir, { recursive: true })
  const entries = discoverCountryFiles(inDir)
  const countries = []

  for (const entry of entries) {
    const start = Date.now()
    const info = buildCountryPack(entry, outDir)
    countries.push(info)
    const elapsed = ((Date.now() - start) / 1000).toFixed(2)
    const gzMB = (info.gzip_bytes / 1024 / 1024).toFixed(2)
    const dbMB = (info.sqlite_bytes / 1024 / 1024).toFixed(2)
    console.log(
      `[${info.code}] ${info.registry}: ${info.stations} stations | ${dbMB} MB sqlite -> ${gzMB} MB gz (${elapsed}s)`
    )
  }

  const manifest = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    countries,
  }
  const manifestPath = path.join(outDir, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`Manifest written: ${manifestPath} (${countries.length} countries)`)
  return manifest
}

function parseArgs(argv) {
  let inDir = DEFAULT_IN
  let outDir = DEFAULT_OUT
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--in' && argv[i + 1]) {
      inDir = path.resolve(argv[++i])
    } else if (arg.startsWith('--in=')) {
      inDir = path.resolve(arg.slice('--in='.length))
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[++i])
    } else if (arg.startsWith('--out=')) {
      outDir = path.resolve(arg.slice('--out='.length))
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-sqlite.mjs [--in public] [--out dist/mobile]')
      process.exit(0)
    }
  }
  return { inDir, outDir }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const opts = parseArgs(process.argv.slice(2))
  buildAllPacks(opts)
}
