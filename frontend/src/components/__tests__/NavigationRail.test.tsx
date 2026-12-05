import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it } from 'vitest'
import { NavigationRail } from '../TopNav'

it('在紧凑主导航中打开工具，支持 Escape 返回焦点，并能直接切换到设置', () => {
  render(<MemoryRouter initialEntries={['/gallery']}><NavigationRail /></MemoryRouter>)
  const navigation = screen.getByRole('navigation', { name: '主导航' })
  const toggle = within(navigation).getByRole('button', { name: '更多' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const settings = within(navigation).getByRole('link', { name: '设置' })
  settings.focus()
  fireEvent.keyDown(settings, { key: 'Escape' })
  expect(toggle).toHaveFocus()
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  fireEvent.click(settings)
  expect(settings).toHaveAttribute('aria-current', 'page')
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
})
