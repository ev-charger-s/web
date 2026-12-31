#!/usr/bin/env node
/**
 * scripts/process-ocm.mjs
 *
 * Converts raw OpenChargeMap JSON files (data/ocm/<cc>.json) into
 * public/ocm-<cc>.db.json files matching the unified ChargerStation schema.
 *
 * Strictly excludes countries covered by official NAP registries (pl, de, fr, nl, be).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EXTRA_CONNECTORS,
  createUniqueIdGenerator,
  groupStationsByCoords,
  inferChargingModes,
  isValidCoords,
  normalizePowerKw,
  roundCoord,
} from './lib/ocpi-connectors.mjs'
import { writeDbJson } from './lib/json-output.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(__dirname, '..', 'data', 'ocm')
const OUTPUT_DIR = path.join(__dirname, '..', 'public')

export const OFFICIAL_NAP_CODES = new Set(['pl', 'de', 'fr', 'nl', 'be'])

/**
 * OpenChargeMap ConnectionTypeID → EIPA interface_id.
 * Source: https://api.openchargemap.io/v3/referencedata/
 */
export const OCM_CONNECTION_MAP = Object.freeze({
  33: 29,   // CCS (Type 2)
  25: 10,   // Type 2 (Socket Only)
  1036: 17, // Type 2 (Tethered Connector)
  2: 11,    // CHAdeMO
  27: 25,   // Tesla (Model S/X)
  30: 25,   // Tesla Supercharger
  1: 20,    // Type 1 (J1772)
  32: 30,   // CCS (Type 1)
  28: 6,    // Europlug / Schuko (CEE 7/4)
  23: 5,    // CEE 7/5 (Type E)
  17: 22,   // CEE 5 Pin (3-phase)
  18: 22,   // CEE 7/7 / 3-phase
  16: 21,   // CEE 3 Pin (1-phase)
  34: 22,   // IEC 60309 3-phase
  35: 22,   // IEC 60309 5-pin
  26: 18,   // Type 3C (Scame)
})

function mapOcmStatus(statusTypeId) {
  if (statusTypeId === 50) return 'AVAILABLE'
  if (statusTypeId === 100 || statusTypeId === 150 || statusTypeId === 200) return 'OUT_OF_ORDER'
  return undefined
}

/**
 * Pure transformation of OpenChargeMap POI objects into grouped ChargerStation records.
 * @param {Array<object>} pois
 * @param {string} countryCode  Lowercase ISO-2 code, e.g. 'at'
 */
export function transformOcmPoiList(pois, countryCode) {
  const cc = String(countryCode).toLowerCase()
  if (OFFICIAL_NAP_CODES.has(cc)) {
    throw new Error(`Refusing to process OCM data for official NAP country '${cc}'`)
  }
  const genId = createUniqueIdGenerator(6)
  const stations = []

  for (const poi of pois || []) {
    const addr = poi?.AddressInfo
    if (!addr) continue
    const lat = Number(addr.Latitude)
    const lng = Number(addr.Longitude)
    if (!isValidCoords(lat, lng)) continue

    const rawConns = Array.isArray(poi.Connections) ? poi.Connections : []
    const connectors = []
    const ifaceIds = new Set()
    const modes = new Set()
    let maxPowerKw = 0

    for (let idx = 0; idx < rawConns.length; idx++) {
      const c = rawConns[idx]
      const ifaceId = OCM_CONNECTION_MAP[c?.ConnectionTypeID]
      if (ifaceId == null) continue
      const kw = normalizePowerKw(Number(c.PowerKW || 0))
      const powerType = c.CurrentTypeID === 30 ? 'DC' : c.CurrentTypeID === 20 ? 'AC_3_PHASE' : c.CurrentTypeID === 10 ? 'AC_1_PHASE' : undefined
      const qty = Math.min(Math.max(Number(c.Quantity) || 1, 1), 20)
      for (let q = 0; q < qty; q++) {
        connectors.push({
          id: genId(`ocm:${cc}:${poi.ID}:c:${idx}:${q}`),
          interface_id: ifaceId,
          power_kw: kw > 0 ? kw : undefined,
          max_power_kw: kw > 0 ? kw : undefined,
        })
      }
      ifaceIds.add(ifaceId)
      for (const m of inferChargingModes(ifaceId, kw, powerType)) modes.add(m)
      if (kw > maxPowerKw) maxPowerKw = kw
    }

    if (connectors.length === 0) continue

    const status = mapOcmStatus(poi.StatusTypeID)
    const pointId = genId(`ocm:${cc}:${poi.ID}:pt:0`)
    const operatorName = poi.OperatorInfo?.Title?.trim() || addr.Title?.trim() || undefined

    stations.push({
      id: genId(`ocm:${cc}:${poi.ID}`),
      source: cc,
      lat: roundCoord(lat),
      lng: roundCoord(lng),
      city: addr.Town?.trim() || undefined,
      province: addr.StateOrProvince?.trim() || undefined,
      postal_code: addr.Postcode?.trim() || undefined,
      street: addr.AddressLine1?.trim() || undefined,
      operator_name: operatorName,
      points: [
        {
          id: pointId,
          name: addr.Title?.trim() || undefined,
          status,
          charging_modes: Array.from(modes),
          connectors,
        },
      ],
      charging_modes: Array.from(modes),
      connector_interface_ids: Array.from(ifaceIds),
      max_power_kw: maxPowerKw,
    })
  }

  return groupStationsByCoords(stations)
}

function minimalDictionary() {
  return {
    charging_mode: [
      { id: 3, name: 'Mode 2 AC 1-phase' },
      { id: 5, name: 'Mode 3 AC 1-phase' },
      { id: 6, name: 'Mode 3 AC 3-phase' },
      { id: 7, name: 'Mode 4 DC' },
    ],
    connector_interface: [],
    connector_interface_extra: EXTRA_CONNECTORS,
    station_authentication_method: [],
    station_payment_method: [],
    company_type: [],
    country: [],
    weekday: [],
  }
}

function main() {
  if (!fs.existsSync(DATA_DIR)) {
    console.log('ℹ  No data/ocm directory found — skipping OpenChargeMap processing.')
    return
  }

  const files = fs
    .readdirSync(DATA_DIR)
    .filter((f) => /^[a-z]{2}\.json$/.test(f))
    .sort()

  if (files.length === 0) {
    console.log('ℹ  No raw OCM country files in data/ocm — skipping.')
    return
  }

  for (const file of files) {
    const cc = file.slice(0, 2)
    if (OFFICIAL_NAP_CODES.has(cc)) {
      console.log(`Skipping ${file}: covered by official NAP registry.`)
      continue
    }
    const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'))
    const stations = transformOcmPoiList(raw, cc)
    const payload = {
      stations,
      dictionary: minimalDictionary(),
      generated_at: new Date().toISOString(),
    }
    writeDbJson(OUTPUT_DIR, `ocm-${cc}.db.json`, payload, { sourceKey: cc })
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  main()
}
