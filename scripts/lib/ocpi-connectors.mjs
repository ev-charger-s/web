/**
 * scripts/lib/ocpi-connectors.mjs
 * Shared OCPI connector standard → EIPA interface_id mapping, power normalization,
 * collision-safe ID generation, coordinate validation/grouping, and charging mode inference.
 * Used by process-eipa.mjs, process-bnetza.mjs, process-irve.mjs, process-ndw.mjs, process-beev.mjs.
 */

/** @type {Record<string, {id?: number, name?: string, socket?: number, cable?: number, name_socket?: string, name_cable?: string}>} */
export const STANDARD_MAP = {
  'IEC_62196_T2':           { socket: 10, cable: 17, name_socket: 'IEC 62196 Type 2', name_cable: 'IEC 62196 Type 2 (kabel)' },
  'IEC_62196_T2_COMBO':     { id: 29, name: 'CCS/Combo 2' },
  'CHADEMO':                { id: 11, name: 'CHAdeMO' },
  'IEC_62196_T1':           { socket: 20, cable: 19, name_socket: 'IEC 62196 Type 1', name_cable: 'IEC 62196 Type 1 (kabel)' },
  'IEC_62196_T1_COMBO':     { id: 30, name: 'CCS/Combo 1' },
  'IEC_62196_T3C':          { id: 18, name: 'IEC 62196 Type 3C' },
  'IEC_62196_T3A':          { id: 23, name: 'IEC 62196 Type 3A' },
  'DOMESTIC_E':             { id: 5,  name: 'Domestic-E' },
  'DOMESTIC_F':             { id: 6,  name: 'Domestic-F (Schuko)' },
  'DOMESTIC_H':             { id: 9,  name: 'Domestic-H' },
  'TESLA_S':                { id: 25, name: 'Tesla' },
  'TESLA_R':                { id: 25, name: 'Tesla' },
  'IEC_60309_2_SINGLE_16':  { id: 21, name: 'IEC 60309-2 (1-phase)' },
  'IEC_60309_2_THREE_16':   { id: 22, name: 'IEC 60309-2 (3-phase)' },
  'IEC_60309_2_THREE_32':   { id: 22, name: 'IEC 60309-2 (3-phase)' },
  'IEC_60309_2_THREE_64':   { id: 22, name: 'IEC 60309-2 (3-phase)' },
}

/**
 * Extra connector entries retained for backwards compatibility with legacy negative IDs.
 */
export const EXTRA_CONNECTORS = [
  { id: -2, name: 'TESLA-T2', description: 'Tesla Type 2' },
  { id: -6, name: 'TYPE-3C',  description: 'IEC 62196 Type 3C (Scame)' },
  { id: -7, name: 'CCS1',     description: 'CCS/Combo 1 (Type 1 + DC)' },
]

/**
 * Map an OCPI connector standard + format to an EIPA interface_id and name.
 * @param {string} standard  OCPI standard string, e.g. 'IEC_62196_T2'
 * @param {string} format    OCPI format string, e.g. 'CABLE' or 'SOCKET'
 * @returns {{ id: number|null, name: string }}
 */
export function mapConnector(standard, format) {
  const entry = STANDARD_MAP[standard]
  if (!entry) return { id: null, name: standard || 'Unknown' }
  if (entry.socket != null && entry.cable != null) {
    if (format === 'CABLE') return { id: entry.cable, name: entry.name_cable }
    return { id: entry.socket, name: entry.name_socket }
  }
  return { id: entry.id, name: entry.name }
}

/**
 * Normalize a power value expressed in kW, correcting obvious watt/milliwatt mistakes.
 * @param {number} kw
 * @returns {number}  Normalized kW (rounded to 0.1), or 0 if invalid/unrealistic
 */
export function normalizePowerKw(kw) {
  if (!Number.isFinite(kw) || kw <= 0) return 0
  if (kw > 2000 && kw / 1000 <= 2000) {
    return Math.round((kw / 1000) * 10) / 10
  }
  if (kw > 2000) return 0
  return Math.round(kw * 10) / 10
}

/**
 * Compute connector power in kW from OCPI EVSE/connector objects.
 * OCPI max_electric_power is in watts; falls back to V * A and corrects milliwatt outliers.
 * @param {object} evse
 * @param {object} connector
 * @returns {number}  kW, 0 if unknown
 */
export function powerKw(evse, connector) {
  const raw = connector?.max_electric_power ? connector.max_electric_power / 1000 : 0
  const vaKw = (connector?.max_voltage && connector?.max_amperage)
    ? (connector.max_voltage * connector.max_amperage) / 1000
    : 0

  if (raw > 2000) {
    if (vaKw > 0 && vaKw <= 2000) return Math.round(vaKw * 10) / 10
    if (raw / 1000 <= 2000) return Math.round((raw / 1000) * 10) / 10
    return 0
  }

  if (raw > 0) return Math.round(raw * 10) / 10
  if (vaKw > 0 && vaKw <= 2000) return Math.round(vaKw * 10) / 10
  return 0
}

/**
 * Dual FNV-1a 32-bit hash → 53-bit safe positive integer with a single-digit country prefix.
 * Produces values in `[prefix * 1e12, (prefix + 1) * 1e12 - 1]`, well below Number.MAX_SAFE_INTEGER.
 *
 * Prefixes in use:
 *   PL  — native EIPA IDs (no prefix)
 *   DE  — native BNetzA IDs (no prefix)
 *   FR  — 9
 *   NL  — 8
 *   BE  — 7
 *
 * @param {string} str
 * @param {number} prefix  Single-digit prefix (1-9)
 * @returns {number}
 */
export function hashId(str, prefix) {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= ch
    h2 = Math.imul(h2, 0x01000193) >>> 0
  }
  const combined = ((h1 & 0xff) * 0x100000000 + h2) % 1000000000000
  return prefix * 1000000000000 + combined
}

/**
 * Create a collision-free ID generator for a given numeric prefix.
 * Uses linear probing if two distinct keys ever hash to the same integer.
 * @param {number} prefix  Single-digit prefix (1-9)
 * @returns {(key: string) => number}
 */
export function createUniqueIdGenerator(prefix) {
  const used = new Set()
  const max = (prefix + 1) * 1000000000000
  const base = prefix * 1000000000000
  return (key) => {
    let id = hashId(String(key), prefix)
    while (used.has(id)) {
      id += 1
      if (id >= max) id = base
    }
    used.add(id)
    return id
  }
}

const DC_IFACE_IDS = new Set([11, 29, 30, 35, 36, -2, -3, -7])
const DOMESTIC_IFACE_IDS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, -4])
const AC_IFACE_IDS = new Set([10, 17, 18, 19, 20, 21, 22, 23, 25, -1, -6])

/**
 * Infer EIPA charging_mode IDs from connector interface_id, power (kW), and optional OCPI power_type.
 * EIPA dictionary: 3=Mode2-AC-1p, 5=Mode3-AC-1p, 6=Mode3-AC-3p, 7=Mode4-DC.
 * @param {number|null|undefined} ifaceId
 * @param {number} kw
 * @param {string} [powerType]
 * @returns {number[]}
 */
export function inferChargingModes(ifaceId, kw, powerType) {
  if (powerType === 'DC' || DC_IFACE_IDS.has(ifaceId) || (ifaceId === 25 && kw >= 50)) {
    return [7]
  }
  if (DOMESTIC_IFACE_IDS.has(ifaceId)) {
    return [3]
  }
  if (powerType === 'AC_3_PHASE' || kw > 7.4) {
    return [6]
  }
  if (powerType === 'AC_1_PHASE' || AC_IFACE_IDS.has(ifaceId)) {
    return [5]
  }
  return []
}

/**
 * Validate latitude/longitude, rejecting NaN, non-finite values, Null Island (0,0),
 * and optionally coordinates outside a [minLng, minLat, maxLng, maxLat] bounding box.
 * @param {number} lat
 * @param {number} lng
 * @param {[number, number, number, number]} [bbox]
 * @returns {boolean}
 */
export function isValidCoords(lat, lng, bbox) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) return false
  if (bbox) {
    const [minLng, minLat, maxLng, maxLat] = bbox
    if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) return false
  }
  return true
}

/**
 * Round a coordinate to 6 decimal places (~0.11 m precision).
 * @param {number} val
 * @returns {number}
 */
export function roundCoord(val) {
  return Math.round(val * 1e6) / 1e6
}

/**
 * Group stations sharing identical rounded coordinates into a single location entry.
 * Merges points, deduplicates connector/mode/auth/payment arrays, takes max power,
 * keeps lowest canonical ID, and merges distinct operator names with ' / '.
 * @param {Array<object>} stations
 * @returns {Array<object>}
 */
export function groupStationsByCoords(stations) {
  const groupMap = new Map()
  for (const station of stations) {
    const lat = roundCoord(station.lat)
    const lng = roundCoord(station.lng)
    const key = `${lat}|${lng}`

    if (!groupMap.has(key)) {
      groupMap.set(key, {
        ...station,
        lat,
        lng,
        points: [...(station.points || [])],
        connector_interface_ids: [...new Set(station.connector_interface_ids || [])],
        charging_modes: [...new Set(station.charging_modes || [])],
        authentication_methods: [...new Set(station.authentication_methods || [])],
        payment_methods: [...new Set(station.payment_methods || [])],
      })
    } else {
      const existing = groupMap.get(key)
      existing.points.push(...(station.points || []))
      existing.connector_interface_ids = [
        ...new Set([...existing.connector_interface_ids, ...(station.connector_interface_ids || [])]),
      ]
      existing.charging_modes = [
        ...new Set([...existing.charging_modes, ...(station.charging_modes || [])]),
      ]
      existing.authentication_methods = [
        ...new Set([...existing.authentication_methods, ...(station.authentication_methods || [])]),
      ]
      existing.payment_methods = [
        ...new Set([...existing.payment_methods, ...(station.payment_methods || [])]),
      ]
      existing.max_power_kw = Math.max(existing.max_power_kw || 0, station.max_power_kw || 0)
      if (station.id < existing.id) existing.id = station.id
      if (station.operator_name) {
        const existingOps = existing.operator_name
          ? existing.operator_name.split(' / ').filter(Boolean)
          : []
        if (!existingOps.includes(station.operator_name)) {
          existingOps.push(station.operator_name)
          existing.operator_name = existingOps.join(' / ')
        }
      }
      if (!existing.city && station.city) existing.city = station.city
      if (!existing.postal_code && station.postal_code) existing.postal_code = station.postal_code
      if (!existing.province && station.province) existing.province = station.province
      if (!existing.street && station.street) existing.street = station.street
      if (!existing.street_number && station.street_number) existing.street_number = station.street_number
    }
  }
  return Array.from(groupMap.values())
}
