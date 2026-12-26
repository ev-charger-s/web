import { useState, useEffect, useCallback, useRef } from 'react'
import { getAllStations, queryStations, type DexieStation, type FilterParams, type CountryFilter } from '../db/dexie'

export function useStations(dataLoaded: boolean, country: CountryFilter = 'all', readyKey: string = '') {
  const [stations, setStations] = useState<DexieStation[]>([])
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState<FilterParams>({})
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const applyFilters = useCallback(async (f: FilterParams, c: CountryFilter) => {
    const isEmpty =
      !f.query &&
      (!f.charging_modes || f.charging_modes.length === 0) &&
      (!f.connector_interface_ids || f.connector_interface_ids.length === 0) &&
      f.min_power_kw === undefined &&
      f.max_power_kw === undefined

    if (isEmpty) {
      return getAllStations(c)
    }
    return queryStations(f, c)
  }, [])

  useEffect(() => {
    if (!dataLoaded) return
    let cancelled = false
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(async () => {
      setLoading(true)
      try {
        const results = await applyFilters(filters, country)
        if (!cancelled) setStations(results)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 300)
    return () => {
      cancelled = true
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [filters, applyFilters, dataLoaded, country, readyKey])

  const updateFilters = useCallback((partial: Partial<FilterParams>) => {
    setFilters((prev) => ({ ...prev, ...partial }))
  }, [])

  const clearFilters = useCallback(() => {
    setFilters({})
  }, [])

  return { stations, loading, filters, updateFilters, clearFilters }
}
