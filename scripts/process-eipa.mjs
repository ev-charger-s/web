#!/usr/bin/env node
// scripts/process-eipa.mjs
// Merges EIPA JSON files (including dynamic.json) into public/eipa.db.json for Dexie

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
const dataDir = path.join(__dirname, '..', 'data')
const outputDir = path.join(__dirname, '..', 'public')

function readJSON(name) {
  const file = path.join(dataDir, `${name}.json`)
  if (!fs.existsSync(file)) {
    console.warn(`Warning: ${file} not found, using empty fallback`)
    return { data: [] }
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function mapDynamicStatus(statusObj) {
  if (!statusObj || typeof statusObj !== 'object') return undefined
  if (statusObj.status === 0) return 'OUT_OF_ORDER'
  if (statusObj.status === 1 && statusObj.availability === 1) return 'AVAILABLE'
  if (statusObj.status === 1 && statusObj.availability === 0) return 'OCCUPIED'
  return undefined
}

function mapDynamicPrices(prices) {
  if (!Array.isArray(prices) || prices.length === 0) return {}
  const valid = prices.filter(
    (p) => p && p.price != null && String(p.price).trim() !== ''
  )
  if (valid.length === 0) return {}

  const seen = new Set()
  const unique = []
  for (const p of valid) {
    const unit = p.unit || 'kWh'
    const literal = typeof p.literal === 'string' ? p.literal.trim() : ''
    const key = `${p.price}|${unit}|${literal}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ price: String(p.price).trim(), unit, literal })
  }

  const first = unique[0]
  const priceStr = `${first.price} PLN/${first.unit}`

  const detailParts = []
  const seenDetails = new Set()
  for (const item of unique) {
    const formatted = item.literal && !item.literal.includes('*')
      ? `${item.price} PLN/${item.unit} (${item.literal})`
      : `${item.price} PLN/${item.unit}`
    if (!seenDetails.has(formatted)) {
      seenDetails.add(formatted)
      detailParts.push(formatted)
    }
    if (detailParts.length >= 3) break
  }

  return {
    price: priceStr,
    price_details: detailParts.join(' · '),
  }
}

console.log('Reading source files...')
const operatorData = readJSON('operator')
const poolData = readJSON('pool')
const stationData = readJSON('station')
const pointData = readJSON('point')
const dictionaryData = readJSON('dictionary')
const dynamicData = readJSON('dynamic')

const operators = operatorData.data || []
const pools = poolData.data || []
const stations = stationData.data || []
const points = pointData.data || []
const dynamicUpdates = Array.isArray(dynamicData.data)
  ? dynamicData.data
  : Array.isArray(dynamicData)
    ? dynamicData
    : []

// Build lookup maps
const operatorMap = new Map(operators.map((o) => [o.id, o]))
const poolMap = new Map(pools.map((p) => [p.id, p]))
const dynamicMap = new Map()
for (const u of dynamicUpdates) {
  if (u && u.point_id != null) dynamicMap.set(u.point_id, u)
}

console.log(`Dynamic updates indexed by point_id: ${dynamicMap.size}`)

// Group points by station_id
const pointsByStation = new Map()
for (const point of points) {
  const sid = point.station_id
  if (!pointsByStation.has(sid)) pointsByStation.set(sid, [])
  pointsByStation.get(sid).push(point)
}

console.log(`Processing ${stations.length} stations, ${points.length} points...`)

const processedStations = []
let skipped = 0
let statusCount = 0
let priceCount = 0

for (const station of stations) {
  const lat = Number(station.latitude)
  const lng = Number(station.longitude)
  if (!isValidCoords(lat, lng, [13.5, 48.5, 25.0, 55.5])) {
    skipped++
    continue
  }

  const pool = poolMap.get(station.pool_id) || {}
  const operator = operatorMap.get(pool.operator_id) || {}
  const stationPoints = pointsByStation.get(station.id) || []

  const processedPoints = stationPoints.map((point) => {
    const dyn = dynamicMap.get(point.id)
    const status = typeof point.status === 'string'
      ? point.status
      : mapDynamicStatus(dyn?.status)
    if (status) statusCount++

    const priceInfo = mapDynamicPrices(dyn?.prices)
    const price = point.price || priceInfo.price
    const priceDetails = point.price_details || priceInfo.price_details
    if (price || priceDetails) priceCount++

    const connectors = (point.connectors || []).flatMap((conn) => {
      const interfaces = conn.interfaces || (conn.interface_id != null ? [conn.interface_id] : [])
      const rawPower = conn.max_power_kw || conn.power_kw || conn.power || 0
      const power = normalizePowerKw(Number(rawPower))
      return interfaces.map((iface) => ({
        interface_id: iface,
        ...(power > 0 ? { max_power_kw: power } : {}),
      }))
    })

    let chargingModes = point.charging_modes?.length
      ? point.charging_modes
      : (point.charging_solutions || []).map((s) => s.mode).filter(Boolean)

    if (chargingModes.length === 0 && connectors.length > 0) {
      const inferred = new Set()
      for (const c of connectors) {
        for (const m of inferChargingModes(c.interface_id, c.max_power_kw || 0)) {
          inferred.add(m)
        }
      }
      chargingModes = [...inferred]
    }

    const pt = {
      id: point.id,
      connectors,
    }
    if (point.name) pt.name = point.name
    if (status) pt.status = status
    if (chargingModes.length > 0) pt.charging_modes = [...new Set(chargingModes)]
    if (price) pt.price = price
    if (priceDetails) pt.price_details = priceDetails
    return pt
  })

  const allConnectorIds = [...new Set(
    processedPoints.flatMap((p) => p.connectors.map((c) => c.interface_id)).filter((x) => x != null)
  )]
  const allChargingModes = [...new Set(
    processedPoints.flatMap((p) => p.charging_modes || []).filter(Boolean)
  )]
  const maxPower = processedPoints.reduce((max, p) => {
    const pts = p.connectors.reduce((m, c) => Math.max(m, c.max_power_kw || 0), 0)
    return Math.max(max, pts)
  }, 0)

  processedStations.push({
    id: station.id,
    source: 'pl',
    lat: roundCoord(lat),
    lng: roundCoord(lng),
    city: (pool.city || station.location?.city || '').trim(),
    province: (station.location?.province || '').trim(),
    postal_code: (pool.postal_code || '').trim(),
    street: (pool.street || '').trim(),
    street_number: (pool.street_number || '').trim(),
    operator_name: (operator.name || '').trim(),
    authentication_methods: station.authentication_methods || [],
    payment_methods: station.payment_methods || [],
    points: processedPoints,
    charging_modes: allChargingModes,
    connector_interface_ids: allConnectorIds,
    max_power_kw: Math.round(maxPower * 10) / 10,
  })
}

const groupedStations = groupStationsByCoords(processedStations)
console.log(
  `Grouped ${processedStations.length} stations → ${groupedStations.length} unique locations (skipped: ${skipped}, statuses: ${statusCount}, prices: ${priceCount})`
)

writeDbJson(
  outputDir,
  'eipa.db.json',
  {
    stations: groupedStations,
    dictionary: dictionaryData,
  },
  { sourceKey: 'pl' }
)
