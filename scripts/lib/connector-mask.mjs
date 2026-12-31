/**
 * scripts/lib/connector-mask.mjs
 * Compact connector bitmask shared between build-sqlite.mjs and Android ConnectorType.kt.
 *
 * Bit layout (must match com.mobulum.evchargers.model.ConnectorType):
 *   Bit 0 (1)  : CCS2 (29)
 *   Bit 1 (2)  : Type 2 (10, 17)
 *   Bit 2 (4)  : CHAdeMO (11)
 *   Bit 3 (8)  : Tesla (25, -2)
 *   Bit 4 (16) : Type 1 / CCS1 (19, 20, 30, -7)
 *   Bit 5 (32) : Domestic / Industrial / Other
 */

export const CONNECTOR_BITS = Object.freeze({
  CCS2: 1,
  TYPE2: 2,
  CHADEMO: 4,
  TESLA: 8,
  TYPE1_CCS1: 16,
  OTHER: 32,
})

const CCS2_IDS = new Set([29])
const TYPE2_IDS = new Set([10, 17])
const CHADEMO_IDS = new Set([11])
const TESLA_IDS = new Set([25, -2])
const TYPE1_CCS1_IDS = new Set([19, 20, 30, -7])

/**
 * Compute bitmask integer for an array of EIPA connector interface IDs.
 * @param {number[] | null | undefined} interfaceIds
 * @returns {number}
 */
export function computeConnectorMask(interfaceIds) {
  if (!Array.isArray(interfaceIds) || interfaceIds.length === 0) return 0
  let mask = 0
  for (const id of interfaceIds) {
    if (CCS2_IDS.has(id)) {
      mask |= CONNECTOR_BITS.CCS2
    } else if (TYPE2_IDS.has(id)) {
      mask |= CONNECTOR_BITS.TYPE2
    } else if (CHADEMO_IDS.has(id)) {
      mask |= CONNECTOR_BITS.CHADEMO
    } else if (TESLA_IDS.has(id)) {
      mask |= CONNECTOR_BITS.TESLA
    } else if (TYPE1_CCS1_IDS.has(id)) {
      mask |= CONNECTOR_BITS.TYPE1_CCS1
    } else if (typeof id === 'number' && Number.isFinite(id)) {
      mask |= CONNECTOR_BITS.OTHER
    }
  }
  return mask
}
