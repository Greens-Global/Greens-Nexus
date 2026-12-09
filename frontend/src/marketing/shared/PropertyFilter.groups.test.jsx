// The Location picker on every Marketing page lists the location groups the
// person sees (Neil, 12/04/2026), and a group and a property are one choice.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import PropertyFilter from './PropertyFilter'
import { MarketingScope } from './locationScope'

function setup(group = '') {
  const onGroupChange = vi.fn()
  const onChange = vi.fn()
  const groups = [{ id: 'g1', name: 'Storage', places: ['Greens Murrieta'] }, { id: 'g2', name: 'Medical', places: ['Kadakia Medical'] }]
  render(
    <MarketingScope.Provider value={{ shared: true, group, groups, onGroupChange }}>
      <PropertyFilter value="All Properties" options={['Greens Murrieta']} onChange={onChange} />
    </MarketingScope.Provider>,
  )
  return { onGroupChange, onChange }
}

describe('Location picker groups', () => {
  it('offers the groups and picks one', () => {
    const { onGroupChange, onChange } = setup()
    fireEvent.click(screen.getByRole('button', { name: /All Properties/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Storage' }))
    expect(onGroupChange).toHaveBeenCalledWith('g1')
    expect(onChange).toHaveBeenCalledWith('All Properties')
  })

  it('shows the picked group, and a property clears it', () => {
    const { onGroupChange, onChange } = setup('g2')
    fireEvent.click(screen.getByRole('button', { name: /Medical/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Greens Murrieta' }))
    expect(onGroupChange).toHaveBeenCalledWith('')
    expect(onChange).toHaveBeenCalledWith('Greens Murrieta')
  })
})
