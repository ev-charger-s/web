import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import StationPanel from '../components/StationPanel/StationPanel'
import type { ChargerStation, EIPADictionary } from '../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

const mockDictionary: EIPADictionary = {
  charging_mode: [{ id: 6, name: 'Mode3-AC-3p' }],
  connector_interface: [{ id: 10, name: 'IEC-62196-T2-F-NOCABLE', description: 'IEC 62196 Type 2' }],
  connector_interface_extra: [{ id: -4, name: 'TYPE-EF', description: 'Type E/F (FR)' }],
  station_authentication_method: [],
  station_payment_method: [{ id: 4, description: 'Payment card' }],
  company_type: [],
  country: [],
  weekday: [],
}

const mockStation: ChargerStation = {
  id: 123,
  source: 'pl',
  lat: 52.23,
  lng: 21.01,
  city: 'Warszawa',
  street: 'Marszałkowska',
  operator_name: 'Test Operator',
  payment_methods: [4],
  connector_interface_ids: [10, -4],
  max_power_kw: 22,
  points: [
    {
      id: 1,
      status: 'AVAILABLE',
      charging_modes: [6],
      connectors: [{ interface_id: 10, max_power_kw: 22 }],
      price_details: '1.99 PLN/kWh (DAY)',
    },
    {
      id: 2,
      status: 'OCCUPIED',
      connectors: [{ interface_id: -4, power_kw: 3.7 }],
      price: '1.50 PLN/kWh',
    },
    {
      id: 3,
      status: 'OUT_OF_ORDER',
      connectors: [{ interface_id: 10 }],
    },
  ],
}

describe('StationPanel', () => {
  it('renders AVAILABLE, OCCUPIED, and OUT_OF_ORDER statuses', () => {
    render(<StationPanel station={mockStation} dictionary={mockDictionary} onClose={vi.fn()} />)
    expect(screen.getByText('status_available')).toBeInTheDocument()
    expect(screen.getByText('status_occupied')).toBeInTheDocument()
    expect(screen.getByText('status_out_of_order')).toBeInTheDocument()
  })

  it('renders price_details and falls back to price', () => {
    render(<StationPanel station={mockStation} dictionary={mockDictionary} onClose={vi.fn()} />)
    expect(screen.getByText('1.99 PLN/kWh (DAY)')).toBeInTheDocument()
    expect(screen.getByText('1.50 PLN/kWh')).toBeInTheDocument()
  })

  it('resolves extra connector IDs and handles legacy power_kw fallback', () => {
    render(<StationPanel station={mockStation} dictionary={mockDictionary} onClose={vi.fn()} />)
    expect(screen.getByText('Type E/F (FR)')).toBeInTheDocument()
    expect(screen.getByText('(3.7 kW)')).toBeInTheDocument()
    expect(screen.getByText('(22 kW)')).toBeInTheDocument()
  })

  it('renders nothing when station is null', () => {
    const { container } = render(
      <StationPanel station={null} dictionary={mockDictionary} onClose={vi.fn()} />
    )
    expect(container.firstChild).toBeNull()
  })
})
