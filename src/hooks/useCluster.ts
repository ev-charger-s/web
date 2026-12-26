import { useEffect, useRef, useState, useCallback } from 'react'
import type Supercluster from 'supercluster'
import type { DexieStation } from '../db/dexie'

export type ClusterItem =
  | Supercluster.ClusterFeature<Supercluster.AnyProps>
  | Supercluster.PointFeature<{ id: number; max_power_kw: number; connector_interface_ids: number[] }>

export interface UseClusterResult {
  clusters: ClusterItem[]
  ready: boolean
  getClusters: (bbox: [number, number, number, number], zoom: number) => void
  getClusterExpansionZoom: (clusterId: number) => Promise<number>
}

export function useCluster(stations: DexieStation[], dataLoaded: boolean): UseClusterResult {
  const workerRef = useRef<Worker | null>(null)
  const [clusters, setClusters] = useState<ClusterItem[]>([])
  const [ready, setReady] = useState(false)
  const reqIdRef = useRef(0)
  const zoomReqIdRef = useRef(0)
  const pendingZoomRef = useRef<Map<number, (zoom: number) => void>>(new Map())
  // Keep last bbox/zoom to re-query after worker ready
  const lastQueryRef = useRef<{ bbox: [number, number, number, number]; zoom: number } | null>(null)

  useEffect(() => {
    if (!dataLoaded || stations.length === 0) return

    const worker = new Worker(new URL('../workers/cluster.worker.ts', import.meta.url), { type: 'module' })
    workerRef.current = worker
    const pendingZoom = pendingZoomRef.current

    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data
      if (msg.type === 'ready') {
        setReady(true)
        if (lastQueryRef.current) {
          const { bbox, zoom } = lastQueryRef.current
          const id = ++reqIdRef.current
          worker.postMessage({ type: 'getClusters', bbox, zoom, reqId: id })
        }
      } else if (msg.type === 'clusters') {
        // Ignore stale out-of-order responses
        if (msg.reqId === reqIdRef.current) {
          setClusters(msg.clusters)
        }
      } else if (msg.type === 'expansionZoom') {
        const resolve = pendingZoom.get(msg.reqId)
        if (resolve) {
          pendingZoom.delete(msg.reqId)
          resolve(msg.zoom)
        }
      }
    }

    const points = stations.map((s) => ({
      id: s.id,
      lat: s.lat,
      lng: s.lng,
      max_power_kw: s.max_power_kw,
      connector_interface_ids: s.connector_interface_ids ?? [],
    }))
    worker.postMessage({ type: 'load', points })

    return () => {
      for (const resolve of pendingZoom.values()) {
        resolve(12)
      }
      pendingZoom.clear()
      worker.terminate()
      workerRef.current = null
      setReady(false)
    }
  }, [dataLoaded, stations])

  const getClusters = useCallback((bbox: [number, number, number, number], zoom: number) => {
    lastQueryRef.current = { bbox, zoom }
    if (!workerRef.current || !ready) return
    const id = ++reqIdRef.current
    workerRef.current.postMessage({ type: 'getClusters', bbox, zoom, reqId: id })
  }, [ready])

  const getClusterExpansionZoom = useCallback((clusterId: number): Promise<number> => {
    const worker = workerRef.current
    if (!worker || !ready) return Promise.resolve(12)
    return new Promise((resolve) => {
      const id = ++zoomReqIdRef.current
      pendingZoomRef.current.set(id, resolve)
      worker.postMessage({ type: 'getExpansionZoom', clusterId, reqId: id })
    })
  }, [ready])

  return { clusters, ready, getClusters, getClusterExpansionZoom }
}
