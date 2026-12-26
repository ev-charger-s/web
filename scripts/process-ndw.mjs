#!/usr/bin/env node
// scripts/process-ndw.mjs
// Converts NDW OCPI JSON → public/ndw.db.json
// Same ChargerStation format as eipa.db.json, with source: 'nl'
//
// Input: data/ndw/charging_point_locations_ocpi.json
// Format: OCPI 2.x Location objects (one location = one station)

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
const inputFile = path.join(__dirname, '..', 'data', 'ndw', 'charging_point_locations_ocpi.json')
const outputDir = path.join(__dirname, '..', 'public')

console.log(`Reading: ${inputFile} ...`)
const raw = fs.readFileSync(inputFile, 'utf8')
const locations = JSON.parse(raw)
console.log(`Locations: ${locations.length}`)

const genStationId = createUniqueIdGenerator(8)
const genPointId = createUniqueIdGenerator(8)

const rawStations = []
let skipped = 0

for (const loc of locations) {
  const lat = parseFloat(loc.coordinates?.latitude)
  const lng = parseFloat(loc.coordinates?.longitude)
  if (!isValidCoords(lat, lng, [2.5, 50.0, 8.0, 54.0])) {
    skipped++
    continue
  }

  const evses = loc.evses || []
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
    const ptKey = evse.uid || evse.evse_id || `${loc.party_id}|${loc.id}|pt-${idx}`
    const pt = {
      id: genPointId(ptKey),
      connectors,
    }
    if (pointModes.size > 0) pt.charging_modes = [...pointModes]
    points.push(pt)
  }

  const street = (loc.address || '').trim()
  const streetNumMatch = street.match(/^(\d+[\w-]*)\s+(.+)/)
  const streetName = streetNumMatch ? streetNumMatch[2] : street
  const streetNum = streetNumMatch ? streetNumMatch[1] : ''

  rawStations.push({
    id: genStationId(`${loc.party_id}|${loc.id}`),
    source: 'nl',
    lat: roundCoord(lat),
    lng: roundCoord(lng),
    city: (loc.city || '').trim(),
    province: (loc.state || '').trim(),
    postal_code: (loc.postal_code || '').trim(),
    street: streetName,
    street_number: streetNum,
    operator_name: (loc.operator?.name || '').trim(),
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
  'ndw.db.json',
  {
    stations,
    source: 'nl',
  },
  { sourceKey: 'nl' }
)
