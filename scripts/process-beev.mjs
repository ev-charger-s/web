#!/usr/bin/env node
// scripts/process-beev.mjs
// Converts road.io OCPI 2.2.1 JSON → public/beev.db.json
// Same ChargerStation format as eipa.db.json, with source: 'be'
//
// Input: data/beev/locations.json
// Format: OCPI 2.2.1 Location objects (one location = one station)

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  mapConnector,
  powerKw,
  createUniqueIdGenerator,
  inferChargingModes,
  isValidCoords,
  roundCoord,
  groupStationsByCoords,
} from './lib/ocpi-connectors.mjs'
import { writeDbJson } from './lib/json-output.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const inputFile = path.join(__dirname, '..', 'data', 'beev', 'locations.json')
const outputDir = path.join(__dirname, '..', 'public')

console.log(`Reading: ${inputFile} ...`)
const raw = fs.readFileSync(inputFile, 'utf8')
const locations = JSON.parse(raw)
console.log(`Locations: ${locations.length}`)

const genStationId = createUniqueIdGenerator(7)
const genPointId = createUniqueIdGenerator(7)

const rawStations = []
let skipped = 0

for (const loc of locations) {
  // Filter only Belgian locations
  if (loc.country_code !== 'BE' && loc.country !== 'BEL') {
    skipped++
    continue
  }

  const lat = parseFloat(loc.coordinates?.latitude)
  const lng = parseFloat(loc.coordinates?.longitude)
  if (!isValidCoords(lat, lng, [2.0, 49.0, 6.8, 52.0])) {
    skipped++
    continue
  }

  const evses = (loc.evses || []).filter((e) => e.status !== 'REMOVED')
  if (evses.length === 0) {
    skipped++
    continue
  }

  const points = []
  const connIfaceIds = new Set()
  const stationModes = new Set()
  let maxPower = 0

  for (let idx = 0; idx < evses.length; idx++) {
    const evse = evses[idx]
    const connectors = []
    const pointModes = new Set()
    for (const c of (evse.connectors || [])) {
      const { id: ifaceId } = mapConnector(c.standard, c.format)
      const kw = powerKw(evse, c)
      connectors.push({
        interface_id: ifaceId,
        ...(kw > 0 ? { max_power_kw: kw } : {}),
      })
      if (ifaceId != null) connIfaceIds.add(ifaceId)
      for (const m of inferChargingModes(ifaceId, kw, c.power_type)) {
        pointModes.add(m)
        stationModes.add(m)
      }
      if (kw > maxPower) maxPower = kw
    }
    const ptKey = evse.uid || evse.evse_id || `BE|${loc.party_id || ''}|${loc.id || ''}|pt-${idx}`
    const pt = {
      id: genPointId(`${ptKey}-pt`),
      connectors,
    }
    if (pointModes.size > 0) pt.charging_modes = [...pointModes]
    points.push(pt)
  }

  rawStations.push({
    id: genStationId(`BE|${loc.party_id || ''}|${loc.id || ''}`),
    source: 'be',
    lat: roundCoord(lat),
    lng: roundCoord(lng),
    city: (loc.city || '').trim(),
    postal_code: (loc.postal_code || '').trim(),
    street: (loc.address || '').trim(),
    operator_name: (loc.operator?.name || loc.suboperator?.name || '').trim(),
    points,
    charging_modes: [...stationModes],
    connector_interface_ids: [...connIfaceIds],
    max_power_kw: Math.round(maxPower * 10) / 10,
  })
}

const stations = groupStationsByCoords(rawStations)
console.log(`Processed: ${rawStations.length}, grouped: ${stations.length}, skipped: ${skipped}`)

writeDbJson(
  outputDir,
  'beev.db.json',
  {
    stations,
    source: 'be',
  },
  { sourceKey: 'be' }
)
