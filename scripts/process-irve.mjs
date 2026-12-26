#!/usr/bin/env node
// scripts/process-irve.mjs
// Converts French IRVE CSV (schema v2.3.x) → public/irve.db.json
// Same ChargerStation format as eipa.db.json, with source: 'fr'
//
// IRVE CSV: UTF-8, comma-separated, one row = one PDC (point de charge)
// Grouping: by id_station_itinerance, then by exact rounded coordinates

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  createUniqueIdGenerator,
  inferChargingModes,
  normalizePowerKw,
  isValidCoords,
  roundCoord,
  groupStationsByCoords,
} from './lib/ocpi-connectors.mjs'
import { writeDbJson } from './lib/json-output.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dataDir = path.join(__dirname, '..', 'data', 'irve')
const outputDir = path.join(__dirname, '..', 'public')

// --- Connector mapping: IRVE boolean columns → EIPA interface_id ---
const CONNECTOR_COLUMNS = [
  { col: 'prise_type_2',         id: 17, name: 'IEC 62196 Type 2' },
  { col: 'prise_type_combo_ccs', id: 29, name: 'CCS/Combo 2' },
  { col: 'prise_type_chademo',   id: 11, name: 'CHAdeMO' },
  { col: 'prise_type_ef',        id: 7,  name: 'Type E/F (FR)' },
  { col: 'prise_type_autre',     id: -5, name: 'Autre (FR)' },
]

const EXTRA_CONNECTORS = [
  { id: -5, name: 'AUTRE', description: 'Autre type de prise (IRVE)' },
]

// --- CSV parser (UTF-8, comma separator, RFC 4180 quoting) ---
function parseCSVLine(line) {
  const fields = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { field += '"'; i++ }
      else inQuotes = !inQuotes
    } else if (ch === ',' && !inQuotes) {
      fields.push(field)
      field = ''
    } else {
      field += ch
    }
  }
  fields.push(field)
  return fields
}

// Resolve CSV file path
const existingDb = path.join(outputDir, 'irve.db.json')
const latestPath = path.join(dataDir, 'latest.txt')
let latestFile = fs.existsSync(latestPath)
  ? fs.readFileSync(latestPath, 'utf8').trim()
  : ''

let csvPath = latestFile ? path.join(dataDir, latestFile) : ''

// When testing with OUTPUT_DIR against a local CSV, fall back to any available CSV if latest.txt points elsewhere
if ((!csvPath || !fs.existsSync(csvPath)) && process.env.OUTPUT_DIR) {
  const available = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((f) => f.endsWith('.csv')).sort().reverse()
    : []
  if (available.length > 0) {
    latestFile = available[0]
    csvPath = path.join(dataDir, latestFile)
  }
}

if (!csvPath || !fs.existsSync(csvPath)) {
  if (!process.env.OUTPUT_DIR && fs.existsSync(existingDb)) {
    console.log(`CSV not present locally and irve.db.json is already up to date, skipping.`)
    process.exit(0)
  }
  console.error('No IRVE CSV found in data/irve/. Run fetch-irve.mjs first.')
  process.exit(1)
}

console.log(`Reading: ${latestFile} ...`)
const content = fs.readFileSync(csvPath, 'utf8')
const lines = content.split(/\r?\n/)

const header = parseCSVLine(lines[0])
console.log(`Columns: ${header.length}, rows: ${lines.length - 1}`)

function col(name) {
  const i = header.indexOf(name)
  if (i === -1) throw new Error(`Column not found: ${name}`)
  return i
}

const COL = {
  STATION_ID:     col('id_station_itinerance'),
  PDC_ID:         col('id_pdc_itinerance'),
  OPERATOR:       col('nom_operateur'),
  ADDRESS:        col('adresse_station'),
  COMMUNE:        col('consolidated_commune'),
  POSTAL:         col('consolidated_code_postal'),
  LNG:            col('consolidated_longitude'),
  LAT:            col('consolidated_latitude'),
  POWER:          col('puissance_nominale'),
  GRATUIT:        col('gratuit'),
  PAIEMENT_CB:    col('paiement_cb'),
  PAIEMENT_AUTRE: col('paiement_autre'),
}
const CONN_COLS = CONNECTOR_COLUMNS.map((c) => ({ ...c, idx: col(c.col) }))

const genStationId = createUniqueIdGenerator(9)
const genPointId = createUniqueIdGenerator(9)

const POSTAL_CITY_RE = /\b(\d{4,5})\s+([A-Za-zÀ-ÿ'\-\s]+?)(?:,|\s+France|$)/i

function extractPostalCity(address) {
  if (!address) return { postal: '', city: '' }
  const match = address.match(POSTAL_CITY_RE)
  if (!match) return { postal: '', city: '' }
  return {
    postal: match[1].trim(),
    city: match[2].replace(/[,\s]+$/, '').trim(),
  }
}

const stationMap = new Map() // id_station_itinerance → station data
let skipped = 0
let pdcCount = 0
let recoveredCityCount = 0

for (let i = 1; i < lines.length; i++) {
  const line = lines[i].trim()
  if (!line) continue

  const row = parseCSVLine(line)
  if (row.length < 20) continue

  const lng = parseFloat(row[COL.LNG]?.trim())
  const lat = parseFloat(row[COL.LAT]?.trim())
  if (!isValidCoords(lat, lng) || (lat > -5 && lat < 10 && lng > -5 && lng < 10)) {
    skipped++
    continue
  }

  const stationId = row[COL.STATION_ID]?.trim()
  if (!stationId) {
    skipped++
    continue
  }

  const rawPower = parseFloat(row[COL.POWER]?.trim()) || 0
  const powerKw = normalizePowerKw(rawPower)

  const connectors = CONN_COLS
    .filter((c) => row[c.idx]?.trim().toLowerCase() === 'true')
    .map((c) => ({
      interface_id: c.id,
      ...(powerKw > 0 ? { max_power_kw: powerKw } : {}),
    }))

  const modeSet = new Set()
  for (const c of connectors) {
    for (const m of inferChargingModes(c.interface_id, powerKw)) {
      modeSet.add(m)
    }
  }
  const modes = [...modeSet]

  // Payment methods (EIPA): 1=free, 4=card, 128=online/other
  const paymentSet = new Set()
  if (row[COL.GRATUIT]?.trim().toLowerCase() === 'true') paymentSet.add(1)
  if (row[COL.PAIEMENT_CB]?.trim().toLowerCase() === 'true') paymentSet.add(4)
  if (row[COL.PAIEMENT_AUTRE]?.trim().toLowerCase() === 'true') paymentSet.add(128)

  const pdcKey = row[COL.PDC_ID]?.trim() || `${stationId}-${i}`
  const point = {
    id: genPointId(pdcKey),
    connectors,
  }
  if (modes.length > 0) point.charging_modes = modes

  pdcCount++

  if (!stationMap.has(stationId)) {
    const address = row[COL.ADDRESS]?.trim() || ''
    let commune = row[COL.COMMUNE]?.trim() || ''
    let postal = row[COL.POSTAL]?.trim() || ''

    if (!commune || !postal) {
      const extracted = extractPostalCity(address)
      if (!commune && extracted.city) {
        commune = extracted.city
        recoveredCityCount++
      }
      if (!postal && extracted.postal) {
        postal = extracted.postal
      }
    }

    let street = address
    let streetNumber = ''
    const numMatch = street.match(/^(\d+[\w-]*)\s+(.+)/)
    if (numMatch) {
      streetNumber = numMatch[1]
      street = numMatch[2]
    }

    stationMap.set(stationId, {
      id: genStationId(stationId),
      source: 'fr',
      lat: roundCoord(lat),
      lng: roundCoord(lng),
      city: commune,
      postal_code: postal,
      street,
      street_number: streetNumber,
      operator_name: row[COL.OPERATOR]?.trim() || '',
      payment_methods: [...paymentSet],
      points: [point],
      charging_modes: modes,
      connector_interface_ids: [...new Set(connectors.map((c) => c.interface_id))],
      max_power_kw: powerKw,
    })
  } else {
    const st = stationMap.get(stationId)
    st.points.push(point)
    const connIfaceIds = connectors.map((c) => c.interface_id)
    st.connector_interface_ids = [...new Set([...st.connector_interface_ids, ...connIfaceIds])]
    st.charging_modes = [...new Set([...st.charging_modes, ...modes])]
    st.max_power_kw = Math.max(st.max_power_kw, powerKw)
    for (const p of paymentSet) {
      if (!st.payment_methods.includes(p)) st.payment_methods.push(p)
    }
  }
}

const rawStations = Array.from(stationMap.values())
const stations = groupStationsByCoords(rawStations)
console.log(
  `PDCs processed: ${pdcCount}, skipped: ${skipped}, recovered cities: ${recoveredCityCount}`
)
console.log(`Grouped ${rawStations.length} stations → ${stations.length} unique locations`)

writeDbJson(
  outputDir,
  'irve.db.json',
  {
    stations,
    dictionary: { connector_interface_extra: EXTRA_CONNECTORS },
    source: 'fr',
  },
  { sourceKey: 'fr' }
)
