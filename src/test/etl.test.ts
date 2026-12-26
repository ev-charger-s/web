import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
// @ts-expect-error -- ESM .mjs helper without declaration file
import {
  mapConnector,
  powerKw,
  normalizePowerKw,
  createUniqueIdGenerator,
  inferChargingModes,
  isValidCoords,
  groupStationsByCoords,
} from '../../scripts/lib/ocpi-connectors.mjs'
// @ts-expect-error -- ESM .mjs helper without declaration file
import { writeDbJson } from '../../scripts/lib/json-output.mjs'

describe('ocpi-connectors', () => {
  it('maps standard OCPI connectors to EIPA dictionary IDs', () => {
    expect(mapConnector('IEC_62196_T2', 'SOCKET').id).toBe(10)
    expect(mapConnector('IEC_62196_T2', 'CABLE').id).toBe(17)
    expect(mapConnector('IEC_62196_T1', 'SOCKET').id).toBe(20)
    expect(mapConnector('IEC_62196_T1', 'CABLE').id).toBe(19)
    expect(mapConnector('IEC_62196_T1_COMBO', 'CABLE').id).toBe(30)
    expect(mapConnector('IEC_62196_T3C', 'SOCKET').id).toBe(18)
    expect(mapConnector('IEC_60309_2_THREE_16', 'SOCKET').id).toBe(22)
    expect(mapConnector('IEC_60309_2_SINGLE_16', 'SOCKET').id).toBe(21)
    expect(mapConnector('DOMESTIC_H', 'SOCKET').id).toBe(9)
    expect(mapConnector('UNKNOWN_FOO', 'SOCKET').id).toBeNull()
  })

  it('normalizes power outliers in watts/milliwatts', () => {
    expect(normalizePowerKw(22)).toBe(22)
    expect(normalizePowerKw(160000)).toBe(160)
    expect(normalizePowerKw(5000000)).toBe(0)
    expect(normalizePowerKw(-5)).toBe(0)

    // NDW-style milliwatt mistake with valid V*A fallback
    expect(
      powerKw({}, { max_electric_power: 7360000, max_voltage: 230, max_amperage: 32 })
    ).toBe(7.4)
    expect(powerKw({}, { max_electric_power: 150000 })).toBe(150)
    expect(powerKw({}, { max_voltage: 400, max_amperage: 32 })).toBe(12.8)
  })

  it('generates collision-free 53-bit safe IDs with country prefix', () => {
    const gen = createUniqueIdGenerator(9)
    const ids = new Set<number>()
    for (let i = 0; i < 5000; i++) {
      const id = gen(`FR*TST*E${i}`)
      expect(Number.isSafeInteger(id)).toBe(true)
      expect(id).toBeGreaterThanOrEqual(9_000_000_000_000)
      expect(id).toBeLessThan(10_000_000_000_000)
      ids.add(id)
    }
    expect(ids.size).toBe(5000)
  })

  it('infers EIPA charging modes', () => {
    expect(inferChargingModes(29, 150, 'DC')).toEqual([7])
    expect(inferChargingModes(11, 50)).toEqual([7])
    expect(inferChargingModes(25, 150)).toEqual([7])
    expect(inferChargingModes(6, 3.7)).toEqual([3])
    expect(inferChargingModes(10, 22, 'AC_3_PHASE')).toEqual([6])
    expect(inferChargingModes(10, 3.7, 'AC_1_PHASE')).toEqual([5])
  })

  it('validates coordinates and rejects Null Island', () => {
    expect(isValidCoords(0, 0)).toBe(false)
    expect(isValidCoords(0.001, -0.001)).toBe(false)
    expect(isValidCoords(NaN, 10)).toBe(false)
    expect(isValidCoords(52.23, 21.01, [14, 49, 24.5, 55])).toBe(true)
    expect(isValidCoords(40, 21.01, [14, 49, 24.5, 55])).toBe(false)
  })

  it('groups stations at identical rounded coordinates', () => {
    const grouped = groupStationsByCoords([
      {
        id: 20,
        lat: 52.1234561,
        lng: 21.1234561,
        operator_name: 'Op A',
        points: [{ id: 1, connectors: [] }],
        connector_interface_ids: [10],
        charging_modes: [6],
        payment_methods: [1],
        max_power_kw: 22,
      },
      {
        id: 10,
        lat: 52.1234562,
        lng: 21.1234562,
        operator_name: 'Op B',
        points: [{ id: 2, connectors: [] }],
        connector_interface_ids: [29],
        charging_modes: [7],
        payment_methods: [4],
        max_power_kw: 150,
      },
    ])
    expect(grouped).toHaveLength(1)
    expect(grouped[0].id).toBe(10)
    expect(grouped[0].points).toHaveLength(2)
    expect(grouped[0].connector_interface_ids).toEqual([10, 29])
    expect(grouped[0].charging_modes).toEqual([6, 7])
    expect(grouped[0].payment_methods).toEqual([1, 4])
    expect(grouped[0].max_power_kw).toBe(150)
    expect(grouped[0].operator_name).toBe('Op A / Op B')
  })
})

describe('writeDbJson', () => {
  it('slims optional fields, updates manifest, and skips unchanged writes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-json-out-'))
    try {
      const payload = {
        stations: [
          {
            id: 1,
            source: 'pl',
            lat: 52.23,
            lng: 21.01,
            city: '',
            province: 'mazowieckie',
            operator_id: 0,
            connector_names: ['Type 2'],
            authentication_methods: [],
            payment_methods: [],
            charging_modes: [6],
            connector_interface_ids: [10],
            max_power_kw: 22,
            points: [],
          },
        ],
      }

      const r1 = writeDbJson(tmpDir, 'test.db.json', payload, { sourceKey: 'pl' })
      expect(r1.written).toBe(true)

      const written = JSON.parse(fs.readFileSync(r1.outputFile, 'utf8'))
      expect(written.stations[0].city).toBeUndefined()
      expect(written.stations[0].operator_id).toBeUndefined()
      expect(written.stations[0].connector_names).toBeUndefined()
      expect(written.stations[0].authentication_methods).toBeUndefined()
      expect(written.stations[0].payment_methods).toBeUndefined()
      expect(written.stations[0].province).toBe('mazowieckie')

      const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'manifest.json'), 'utf8'))
      expect(manifest.pl).toBe(r1.generatedAt)

      // Second identical write must be skipped
      const r2 = writeDbJson(tmpDir, 'test.db.json', payload, { sourceKey: 'pl' })
      expect(r2.written).toBe(false)
      expect(r2.generatedAt).toBe(r1.generatedAt)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
