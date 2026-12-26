#!/usr/bin/env node
// scripts/process-bnetza.mjs
// Converts BNetzA Ladesäulenregister CSV → public/bnetza.db.json
// Same ChargerStation format as eipa.db.json, with source: 'de'

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  inferChargingModes,
  isValidCoords,
  roundCoord,
  normalizePowerKw,
  groupStationsByCoords,
} from './lib/ocpi-connectors.mjs'
import { writeDbJson } from './lib/json-output.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dataDir = path.join(__dirname, '..', 'data', 'bnetza')
const outputDir = path.join(__dirname, '..', 'public')

// --- Connector mapping: BNetzA text → EIPA interface_id ---
const CONNECTOR_MAP = {
  'AC Typ 2 Steckdose':                    { id: 10, name: 'IEC 62196 Type 2' },
  'AC Typ 2 Fahrzeugkupplung':             { id: 17, name: 'IEC 62196 Type 2 (kabel)' },
  'DC Fahrzeugkupplung Typ Combo 2 (CCS)': { id: 29, name: 'CCS/Combo 2' },
  'DC CHAdeMO':                            { id: 11, name: 'CHAdeMO' },
  'AC Typ 1 Steckdose':                    { id: 20, name: 'IEC 62196 Type 1' },
  'AC Schuko':                             { id: 6,  name: 'Domestic-F (Schuko)' },
  'AC CEE 5-polig':                        { id: 22, name: 'IEC 60309-2 (3-phase)' },
  'DC Tesla Fahrzeugkupplung (Typ 2)':     { id: 25, name: 'Tesla Type 2' },
  'DC Megawatt Charging System (MCS)':     { id: 36, name: 'MCS' },
}

// Payment method mapping → EIPA station_payment_method IDs
// EIPA: 0=Nieokreślone, 1=Bezpłatne, 2=Umowa z operatorem, 4=Karta płatnicza, 8=Gotówka, 16=Przedpłacona, 32=Flotowa, 64=Przelew, 128=Internetowa
const PAYMENT_MAP = {
  'Kostenlos':               1,
  'RFID-Karte':              2,
  'Plug & Charge':           2,
  'Kreditkarte (NFC)':       4,
  'Kreditkarte (Lesegerät)': 4,
  'Debitkarte (NFC)':        4,
  'Debitkarte (Lesegerät)':  4,
  'Bargeld':                 8,
  'Onlinezahlungsverfahren': 128,
  'Sonstige':                0,
}

function parseCSVLine(line) {
  const fields = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { field += '"'; i++ }
      else inQuotes = !inQuotes
    } else if (ch === ';' && !inQuotes) {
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
const existingDb = path.join(outputDir, 'bnetza.db.json')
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
    console.log(`CSV not present locally and bnetza.db.json is already up to date, skipping.`)
    process.exit(0)
  }
  console.error('No BNetzA CSV found in data/bnetza/. Run fetch-bnetza.mjs first.')
  process.exit(1)
}

console.log(`Reading: ${latestFile} ...`)
const content = fs.readFileSync(csvPath, 'latin1')
const lines = content.split(/\r?\n/)

// Find actual CSV header row (skip preamble lines that mention "Betreiber")
const headerIdx = lines.findIndex(
  (l) => l.includes('Ladeeinrichtungs-ID') && l.includes('Breitengrad')
)
if (headerIdx === -1) {
  console.error('Could not find header row in CSV')
  process.exit(1)
}

const header = parseCSVLine(lines[headerIdx])
console.log(`Header at line ${headerIdx + 1}, processing up to ${lines.length - headerIdx - 1} rows...`)

// Column indices
const COL = {
  ID:         header.indexOf('Ladeeinrichtungs-ID'),
  OPERATOR:   header.indexOf('Betreiber'),
  POWER:      header.indexOf('Nennleistung Ladeeinrichtung [kW]'),
  STREET:     header.findIndex((h) => h.includes('Stra')),
  HOUSE:      header.indexOf('Hausnummer'),
  POSTAL:     header.indexOf('Postleitzahl'),
  CITY:       header.indexOf('Ort'),
  PROVINCE:   header.indexOf('Bundesland'),
  LAT:        header.findIndex((h) => h.includes('Breitengrad')),
  LNG:        header.findIndex((h) => h.includes('ngengrad')),
  PAYMENT:    header.indexOf('Bezahlsysteme'),
  CONN_START: header.findIndex((h) => h === 'Steckertypen1'),
}

if (COL.ID === -1 || COL.LAT === -1 || COL.LNG === -1 || COL.CONN_START === -1) {
  console.error('Missing required columns in BNetzA CSV header:', COL)
  process.exit(1)
}

function parseConnectors(row) {
  const connectors = []
  for (let slot = 0; slot < 6; slot++) {
    const base = COL.CONN_START + slot * 4
    if (base >= row.length) break
    const typeStr = row[base]?.trim()
    const powerStr = row[base + 1]?.trim()
    if (!typeStr) continue
    const rawPower = powerStr ? parseFloat(powerStr.replace(',', '.')) || 0 : 0
    const power = normalizePowerKw(rawPower)
    for (const t of typeStr.split(';')) {
      const name = t.trim()
      if (!name) continue
      const mapped = CONNECTOR_MAP[name]
      connectors.push({
        interface_id: mapped?.id ?? null,
        max_power_kw: power || null,
      })
    }
  }
  return connectors
}

function parsePayments(payStr) {
  if (!payStr) return []
  const ids = new Set()
  for (const p of payStr.split(';')) {
    const key = p.trim()
    if (key in PAYMENT_MAP) ids.add(PAYMENT_MAP[key])
  }
  return [...ids]
}

const processedStations = []
let skipped = 0

for (let r = headerIdx + 1; r < lines.length; r++) {
  const line = lines[r]
  if (!line || !line.trim()) continue
  const row = parseCSVLine(line)
  if (row.length <= 10 || !row[0].trim()) continue

  const lat = parseFloat(row[COL.LAT]?.trim().replace(',', '.'))
  const lng = parseFloat(row[COL.LNG]?.trim().replace(',', '.'))
  if (!isValidCoords(lat, lng, [5.5, 47.0, 15.5, 55.5])) {
    skipped++
    continue
  }

  const stationId = parseInt(row[COL.ID], 10)
  if (!Number.isFinite(stationId)) {
    skipped++
    continue
  }

  const connectors = parseConnectors(row)
  const allIfaceIds = [...new Set(connectors.map((c) => c.interface_id).filter((x) => x != null))]
  const fallbackPower = normalizePowerKw(parseFloat(row[COL.POWER]?.replace(',', '.')) || 0)
  const maxPower = connectors.reduce((m, c) => Math.max(m, c.max_power_kw || 0), 0) || fallbackPower

  const allModes = new Set()
  const points = connectors.map((conn, i) => {
    const kw = conn.max_power_kw || fallbackPower
    const modes = inferChargingModes(conn.interface_id, kw)
    for (const m of modes) allModes.add(m)
    const pt = {
      id: stationId * 100 + i,
      connectors: [
        {
          interface_id: conn.interface_id,
          ...(conn.max_power_kw ? { max_power_kw: conn.max_power_kw } : {}),
        },
      ],
    }
    if (modes.length > 0) pt.charging_modes = modes
    return pt
  })

  processedStations.push({
    id: stationId,
    source: 'de',
    lat: roundCoord(lat),
    lng: roundCoord(lng),
    city: row[COL.CITY]?.trim() || '',
    province: row[COL.PROVINCE]?.trim() || '',
    postal_code: row[COL.POSTAL]?.trim() || '',
    street: row[COL.STREET]?.trim() || '',
    street_number: row[COL.HOUSE]?.trim() || '',
    operator_name: row[COL.OPERATOR]?.trim() || '',
    payment_methods: parsePayments(row[COL.PAYMENT]),
    points,
    charging_modes: [...allModes],
    connector_interface_ids: allIfaceIds,
    max_power_kw: Math.round(maxPower * 10) / 10,
  })
}

console.log(`Processed: ${processedStations.length}, skipped: ${skipped}`)

const groupedStations = groupStationsByCoords(processedStations)
console.log(`Grouped ${processedStations.length} → ${groupedStations.length} unique locations`)

writeDbJson(
  outputDir,
  'bnetza.db.json',
  {
    stations: groupedStations,
    source: 'de',
  },
  { sourceKey: 'de' }
)
