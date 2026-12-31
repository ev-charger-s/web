import { describe, it, expect } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
// @ts-expect-error -- ESM .mjs helper without declaration file
import { CONNECTOR_BITS, computeConnectorMask } from '../../scripts/lib/connector-mask.mjs'
// @ts-expect-error -- ESM .mjs helper without declaration file
import { buildAllPacks, discoverCountryFiles } from '../../scripts/build-sqlite.mjs'
// @ts-expect-error -- ESM .mjs helper without declaration file
import { transformOcmPoiList } from '../../scripts/process-ocm.mjs'

describe('connector-mask', () => {
  it('computes expected bitmasks for EV connector IDs', () => {
    expect(computeConnectorMask([])).toBe(0)
    expect(computeConnectorMask([29])).toBe(CONNECTOR_BITS.CCS2)
    expect(computeConnectorMask([10, 17])).toBe(CONNECTOR_BITS.TYPE2)
    expect(computeConnectorMask([29, 11])).toBe(CONNECTOR_BITS.CCS2 | CONNECTOR_BITS.CHADEMO)
    expect(computeConnectorMask([25, -2])).toBe(CONNECTOR_BITS.TESLA)
    expect(computeConnectorMask([30, 20])).toBe(CONNECTOR_BITS.TYPE1_CCS1)
    expect(computeConnectorMask([6])).toBe(CONNECTOR_BITS.OTHER)
  })
})

describe('build-sqlite', () => {
  it('builds gzipped SQLite+R-Tree packs, verifies sha256, and excludes duplicate ocm-pl', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-sqlite-test-'))
    const inDir = path.join(tmpRoot, 'public')
    const outDir = path.join(tmpRoot, 'mobile')
    fs.mkdirSync(inDir, { recursive: true })

    try {
      const eipaFixture = {
        generated_at: '2026-12-31T10:00:00.000Z',
        stations: [
          {
            id: 101,
            pool_id: 1,
            source: 'pl',
            lat: 52.2297,
            lng: 21.0122,
            city: 'Warszawa',
            street: 'Marszałkowska',
            operator_name: 'GreenWay',
            max_power_kw: 150,
            connector_interface_ids: [29, 11],
            charging_modes: [7],
            points: [
              {
                id: 5001,
                name: 'Point A',
                status: 'AVAILABLE',
                price: '2.49 PLN/kWh',
                connectors: [{ id: 1, interface_id: 29, max_power_kw: 150 }],
              },
            ],
          },
          {
            id: 102,
            source: 'pl',
            lat: 50.0647,
            lng: 19.945,
            city: 'Kraków',
            operator_name: 'Orlen Charge',
            max_power_kw: 22,
            connector_interface_ids: [10],
            charging_modes: [6],
            points: [
              {
                id: 5002,
                connectors: [{ interface_id: 10, power_kw: 22 }],
              },
            ],
          },
        ],
      }

      fs.writeFileSync(path.join(inDir, 'eipa.db.json'), JSON.stringify(eipaFixture))
      // Duplicate OCM file for PL MUST be ignored
      fs.writeFileSync(path.join(inDir, 'ocm-pl.db.json'), JSON.stringify(eipaFixture))
      // Non-official OCM country AT MUST be included
      fs.writeFileSync(
        path.join(inDir, 'ocm-at.db.json'),
        JSON.stringify({
          generated_at: '2026-12-31T10:00:00.000Z',
          stations: [
            {
              id: 6000000000001,
              source: 'at',
              lat: 48.2082,
              lng: 16.3738,
              city: 'Wien',
              operator_name: 'Smatrics',
              max_power_kw: 300,
              connector_interface_ids: [29],
              points: [{ id: 6000000000002, connectors: [{ interface_id: 29, power_kw: 300 }] }],
            },
          ],
        })
      )

      const discovered = discoverCountryFiles(inDir)
      expect(discovered.map((d: { code: string }) => d.code)).toEqual(['at', 'pl'])

      const manifest = buildAllPacks({ inDir, outDir })
      expect(manifest.schema_version).toBe(1)
      expect(manifest.countries).toHaveLength(2)

      const plInfo = manifest.countries.find((c: { code: string }) => c.code === 'pl')
      expect(plInfo.stations).toBe(2)
      expect(plInfo.has_live_status).toBe(true)

      const gzBuf = fs.readFileSync(path.join(outDir, plInfo.file))
      const sqliteBuf = zlib.gunzipSync(gzBuf)
      const actualSha = crypto.createHash('sha256').update(sqliteBuf).digest('hex')
      expect(actualSha).toBe(plInfo.sha256)

      const dbPath = path.join(tmpRoot, 'pl.sqlite')
      fs.writeFileSync(dbPath, sqliteBuf)
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        // R-Tree bbox around Warsaw
        const warsawRows = db
          .prepare(
            `SELECT s.id, s.city, s.connector_mask, s.points_json
             FROM stations_rtree r
             JOIN stations s ON s.id = r.id
             WHERE r.min_lng >= ? AND r.max_lng <= ? AND r.min_lat >= ? AND r.max_lat <= ?
               AND (s.connector_mask & ?) != 0 AND s.max_power_kw >= ?`
          )
          .all(20.8, 21.2, 52.1, 52.4, CONNECTOR_BITS.CCS2, 50)
        expect(warsawRows).toHaveLength(1)
        expect(warsawRows[0].id).toBe(101)
        expect(warsawRows[0].city).toBe('Warszawa')

        const pts = JSON.parse(String(warsawRows[0].points_json))
        expect(pts[0]).toMatchObject({
          id: 5001,
          s: 'AVAILABLE',
          p: '2.49 PLN/kWh',
          c: [{ i: 29, kw: 150 }],
        })
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('process-ocm', () => {
  it('transforms OCM POIs, groups identical coordinates, and blocks official NAP countries', () => {
    expect(() => transformOcmPoiList([], 'pl')).toThrow(/official NAP/i)

    const result = transformOcmPoiList(
      [
        {
          ID: 1,
          StatusTypeID: 50,
          AddressInfo: {
            Title: 'Wien Hub',
            AddressLine1: 'Ringstrasse 1',
            Town: 'Wien',
            Postcode: '1010',
            Latitude: 48.2082,
            Longitude: 16.3738,
          },
          OperatorInfo: { Title: 'Smatrics' },
          Connections: [
            { ConnectionTypeID: 33, PowerKW: 150, CurrentTypeID: 30, Quantity: 2 },
          ],
        },
        {
          ID: 2,
          StatusTypeID: 100,
          AddressInfo: {
            Title: 'Wien Hub AC',
            Town: 'Wien',
            Latitude: 48.2082,
            Longitude: 16.3738,
          },
          OperatorInfo: { Title: 'Wien Energie' },
          Connections: [
            { ConnectionTypeID: 25, PowerKW: 22, CurrentTypeID: 20, Quantity: 1 },
          ],
        },
      ],
      'at'
    )

    expect(result).toHaveLength(1)
    expect(result[0].source).toBe('at')
    expect(result[0].max_power_kw).toBe(150)
    expect(result[0].connector_interface_ids).toEqual([29, 10])
    expect(result[0].points).toHaveLength(2)
    expect(result[0].points[0].connectors).toHaveLength(2)
    expect(result[0].points[0].status).toBe('AVAILABLE')
    expect(result[0].points[1].status).toBe('OUT_OF_ORDER')
    expect(result[0].operator_name).toBe('Smatrics / Wien Energie')
  })
})
