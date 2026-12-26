import Dexie, { type Table } from 'dexie'
import type { ChargerStation, CountrySource, EIPADictionary } from '../types'

export interface DexieStation extends ChargerStation {
  // search fields (lowercased for case-insensitive matching)
  _search_city: string
  _search_street: string
  _search_postal: string
}

interface MetaEntry {
  key: string
  value: unknown
}

const DB_VERSION = 7
const EIPA_GENERATED_AT_KEY = 'chargers_generated_at'
const DICTIONARY_META_KEY = 'dictionary'

// Fallback labels for legacy negative connector IDs from older cached *.db.json files
const DEFAULT_EXTRA_CONNECTORS: NonNullable<EIPADictionary['connector_interface_extra']> = [
  { id: -1, name: 'CEE-5',    description: 'CEE 5-pin' },
  { id: -2, name: 'TESLA-T2', description: 'Tesla Type 2' },
  { id: -3, name: 'MCS',      description: 'Megawatt Charging System (MCS)' },
  { id: -4, name: 'TYPE-EF',  description: 'Type E/F (French domestic / Schuko)' },
  { id: -5, name: 'AUTRE',    description: 'Autre type de prise (IRVE)' },
  { id: -6, name: 'TYPE-3C',  description: 'IEC 62196 Type 3C (Scame)' },
  { id: -7, name: 'CCS1',     description: 'CCS/Combo 1 (Type 1 + DC)' },
]

const STORE_SCHEMA = 'id, *charging_modes, *connector_interface_ids, max_power_kw'

class ChargerDB extends Dexie {
  stations!: Table<DexieStation>
  bnetza_stations!: Table<DexieStation>
  irve_stations!: Table<DexieStation>
  ndw_stations!: Table<DexieStation>
  beev_stations!: Table<DexieStation>
  meta!: Table<MetaEntry, string>

  constructor() {
    super('ChargerDB')
    this.version(DB_VERSION).stores({
      stations: STORE_SCHEMA,
      bnetza_stations: STORE_SCHEMA,
      irve_stations: STORE_SCHEMA,
      ndw_stations: STORE_SCHEMA,
      beev_stations: STORE_SCHEMA,
      meta: 'key',
    })
  }
}

export const db = new ChargerDB()

// Module-level dictionary — restored from IndexedDB meta store or fetched with eipa.db.json.
let _dictionary: EIPADictionary | null = null
let _manifestPromise: Promise<Partial<Record<CountrySource, string>> | null> | null = null

function fetchManifest(): Promise<Partial<Record<CountrySource, string>> | null> {
  if (!_manifestPromise) {
    _manifestPromise = fetch(`${import.meta.env.BASE_URL}manifest.json`, { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
  }
  return _manifestPromise
}

async function persistDictionary(dict: EIPADictionary | null): Promise<void> {
  if (!dict) return
  try {
    await db.meta.put({ key: DICTIONARY_META_KEY, value: dict })
  } catch {
    // Non-fatal if IndexedDB meta write fails
  }
}

async function restoreDictionary(): Promise<EIPADictionary | null> {
  if (_dictionary) return _dictionary
  try {
    const entry = await db.meta.get(DICTIONARY_META_KEY)
    if (entry?.value) {
      _dictionary = entry.value as EIPADictionary
      mergeExtraConnectors(DEFAULT_EXTRA_CONNECTORS)
      return _dictionary
    }
  } catch {
    // Ignore read errors
  }
  return null
}

function toDexieStation(s: ChargerStation): DexieStation {
  const city = s.city ?? ''
  const street = s.street ?? ''
  const postal = s.postal_code ?? ''
  return {
    ...s,
    source: s.source ?? 'pl',
    pool_id: s.pool_id ?? s.id,
    operator_id: s.operator_id ?? 0,
    city,
    province: s.province ?? '',
    postal_code: postal,
    street,
    street_number: s.street_number ?? '',
    operator_name: s.operator_name ?? '',
    authentication_methods: s.authentication_methods ?? [],
    payment_methods: s.payment_methods ?? [],
    charging_modes: s.charging_modes ?? [],
    connector_interface_ids: s.connector_interface_ids ?? [],
    connector_names: s.connector_names ?? [],
    _search_city: city.toLowerCase(),
    _search_street: street.toLowerCase(),
    _search_postal: postal.toLowerCase(),
  }
}

async function loadSource(opts: {
  url: string
  table: Table<DexieStation>
  generatedAtKey: string
  onProgress?: (loaded: number, total: number) => void
}): Promise<{ count: number; data: { stations: ChargerStation[]; dictionary?: Partial<EIPADictionary>; generated_at: string } }> {
  const res = await fetch(opts.url)
  if (!res.ok) throw new Error(`Failed to fetch ${opts.url}: ${res.status}`)

  const data: {
    stations: ChargerStation[]
    dictionary?: Partial<EIPADictionary>
    generated_at: string
  } = await res.json()

  const storedGeneratedAt = localStorage.getItem(opts.generatedAtKey)
  const existingCount = await opts.table.count()
  if (storedGeneratedAt !== data.generated_at || existingCount === 0) {
    await opts.table.clear()
    const total = data.stations.length
    const CHUNK = 500
    const dexieStations = data.stations.map(toDexieStation)
    for (let i = 0; i < total; i += CHUNK) {
      await opts.table.bulkPut(dexieStations.slice(i, i + CHUNK))
      opts.onProgress?.(Math.min(i + CHUNK, total), total)
    }
    localStorage.setItem(opts.generatedAtKey, data.generated_at)
  } else {
    opts.onProgress?.(data.stations.length, data.stations.length)
  }

  return { count: data.stations.length, data }
}

/**
 * Merge extra connector types from a country db.json into the shared dictionary.
 * Safe to call from concurrent loaders — only adds entries not already present.
 */
function mergeExtraConnectors(extra: EIPADictionary['connector_interface_extra']): boolean {
  if (!_dictionary || !extra?.length) return false
  const existing = _dictionary.connector_interface_extra ?? []
  const merged = [...existing]
  let changed = false
  for (const entry of extra) {
    if (!merged.find((e) => e.id === entry.id)) {
      merged.push(entry)
      changed = true
    }
  }
  if (changed) {
    _dictionary = { ..._dictionary, connector_interface_extra: merged }
  }
  return changed
}

// ── Generic country loader ────────────────────────────────────────────────────

interface CountrySourceOpts {
  sourceKey: Exclude<CountryFilter, 'all'>
  file: string
  table: Table<DexieStation>
  generatedAtKey: string
  onProgress?: (loaded: number, total: number) => void
}

async function loadCountrySource(opts: CountrySourceOpts): Promise<{ count: number }> {
  const [existingCount, manifest] = await Promise.all([
    opts.table.count(),
    fetchManifest(),
  ])
  const storedAt = localStorage.getItem(opts.generatedAtKey)
  const remoteAt = manifest?.[opts.sourceKey]
  const isFresh = existingCount > 0 && !!storedAt && (!remoteAt || remoteAt === storedAt)

  if (isFresh) {
    if (mergeExtraConnectors(DEFAULT_EXTRA_CONNECTORS)) {
      await persistDictionary(_dictionary)
    }
    opts.onProgress?.(existingCount, existingCount)
    return { count: existingCount }
  }

  const { count, data } = await loadSource({
    url: `${import.meta.env.BASE_URL}${opts.file}`,
    table: opts.table,
    generatedAtKey: opts.generatedAtKey,
    onProgress: opts.onProgress,
  })

  const changedDefault = mergeExtraConnectors(DEFAULT_EXTRA_CONNECTORS)
  const changedExtra = mergeExtraConnectors(data.dictionary?.connector_interface_extra)
  if (changedDefault || changedExtra) {
    await persistDictionary(_dictionary)
  }

  return { count }
}

// ── Public loaders ────────────────────────────────────────────────────────────

export async function loadData(
  onProgress?: (loaded: number, total: number) => void
): Promise<{ count: number; dictionary: EIPADictionary }> {
  const [existingCount, manifest] = await Promise.all([
    db.stations.count(),
    fetchManifest(),
    restoreDictionary(),
  ])
  const storedAt = localStorage.getItem(EIPA_GENERATED_AT_KEY)
  const remoteAt = manifest?.pl
  const isFresh = existingCount > 0 && !!storedAt && !!_dictionary && (!remoteAt || remoteAt === storedAt)

  if (isFresh && _dictionary) {
    onProgress?.(existingCount, existingCount)
    return { count: existingCount, dictionary: _dictionary }
  }

  const { count, data } = await loadSource({
    url: `${import.meta.env.BASE_URL}eipa.db.json`,
    table: db.stations,
    generatedAtKey: EIPA_GENERATED_AT_KEY,
    onProgress,
  })

  if (data.dictionary) {
    _dictionary = data.dictionary as EIPADictionary
    mergeExtraConnectors(DEFAULT_EXTRA_CONNECTORS)
    await persistDictionary(_dictionary)
  }

  return { count, dictionary: _dictionary! }
}

export function loadBNetzAData(onProgress?: (loaded: number, total: number) => void) {
  return loadCountrySource({
    sourceKey: 'de',
    file: 'bnetza.db.json',
    table: db.bnetza_stations,
    generatedAtKey: 'bnetza_generated_at',
    onProgress,
  })
}

export function loadIRVEData(onProgress?: (loaded: number, total: number) => void) {
  return loadCountrySource({
    sourceKey: 'fr',
    file: 'irve.db.json',
    table: db.irve_stations,
    generatedAtKey: 'irve_generated_at',
    onProgress,
  })
}

export function loadNDWData(onProgress?: (loaded: number, total: number) => void) {
  return loadCountrySource({
    sourceKey: 'nl',
    file: 'ndw.db.json',
    table: db.ndw_stations,
    generatedAtKey: 'ndw_generated_at',
    onProgress,
  })
}

export function loadBEEVData(onProgress?: (loaded: number, total: number) => void) {
  return loadCountrySource({
    sourceKey: 'be',
    file: 'beev.db.json',
    table: db.beev_stations,
    generatedAtKey: 'beev_generated_at',
    onProgress,
  })
}

export function getDictionary(): EIPADictionary | null {
  return _dictionary
}

export interface FilterParams {
  query?: string
  charging_modes?: number[]
  connector_interface_ids?: number[]
  min_power_kw?: number
  max_power_kw?: number
}

export type CountryFilter = 'pl' | 'de' | 'fr' | 'nl' | 'be' | 'all'

async function queryTable(table: Table<DexieStation>, filters: FilterParams): Promise<DexieStation[]> {
  let results: DexieStation[]
  let usedModeIndex = false
  let usedConnectorIndex = false

  // Pick the most selective single Dexie index; call distinct() for multi-entry indexes.
  if (filters.charging_modes && filters.charging_modes.length > 0) {
    usedModeIndex = true
    results = await table.where('charging_modes').anyOf(filters.charging_modes).distinct().toArray()
  } else if (filters.connector_interface_ids && filters.connector_interface_ids.length > 0) {
    usedConnectorIndex = true
    results = await table.where('connector_interface_ids').anyOf(filters.connector_interface_ids).distinct().toArray()
  } else if (filters.min_power_kw !== undefined) {
    results = await table.where('max_power_kw').aboveOrEqual(filters.min_power_kw).toArray()
  } else {
    results = await table.toArray()
  }

  if (!usedModeIndex && filters.charging_modes && filters.charging_modes.length > 0) {
    const modes = new Set(filters.charging_modes)
    results = results.filter((s) => (s.charging_modes ?? []).some((m) => modes.has(m)))
  }

  if (!usedConnectorIndex && filters.connector_interface_ids && filters.connector_interface_ids.length > 0) {
    const ids = new Set(filters.connector_interface_ids)
    results = results.filter((s) => s.connector_interface_ids.some((id) => ids.has(id)))
  }

  if (filters.query && filters.query.trim().length > 0) {
    const q = filters.query.trim().toLowerCase()
    results = results.filter(
      (s) =>
        s._search_city.includes(q) ||
        s._search_street.includes(q) ||
        s._search_postal.includes(q),
    )
  }

  if (filters.min_power_kw !== undefined) {
    const minPow = filters.min_power_kw
    results = results.filter((s) => s.max_power_kw >= minPow)
  }

  if (filters.max_power_kw !== undefined) {
    const maxPow = filters.max_power_kw
    results = results.filter((s) => s.max_power_kw <= maxPow)
  }

  return results
}

export async function queryStations(filters: FilterParams, country: CountryFilter = 'all'): Promise<DexieStation[]> {
  const [pl, de, fr, nl, be] = await Promise.all([
    country === 'pl' || country === 'all' ? queryTable(db.stations, filters) : Promise.resolve([]),
    country === 'de' || country === 'all' ? queryTable(db.bnetza_stations, filters) : Promise.resolve([]),
    country === 'fr' || country === 'all' ? queryTable(db.irve_stations, filters) : Promise.resolve([]),
    country === 'nl' || country === 'all' ? queryTable(db.ndw_stations, filters) : Promise.resolve([]),
    country === 'be' || country === 'all' ? queryTable(db.beev_stations, filters) : Promise.resolve([]),
  ])
  return [...pl, ...de, ...fr, ...nl, ...be]
}

export async function getAllStations(country: CountryFilter = 'all'): Promise<DexieStation[]> {
  const [pl, de, fr, nl, be] = await Promise.all([
    country === 'pl' || country === 'all' ? db.stations.toArray() : Promise.resolve([]),
    country === 'de' || country === 'all' ? db.bnetza_stations.toArray() : Promise.resolve([]),
    country === 'fr' || country === 'all' ? db.irve_stations.toArray() : Promise.resolve([]),
    country === 'nl' || country === 'all' ? db.ndw_stations.toArray() : Promise.resolve([]),
    country === 'be' || country === 'all' ? db.beev_stations.toArray() : Promise.resolve([]),
  ])
  return [...pl, ...de, ...fr, ...nl, ...be]
}
