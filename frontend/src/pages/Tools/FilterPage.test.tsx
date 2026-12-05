import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import FilterPage from './FilterPage'

function open(path = '/tools/filter') {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/tools/filter/*" element={<FilterPage />} />
  </Routes></MemoryRouter>)
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
afterEach(() => vi.unstubAllGlobals())

it('提交者只能收件和查本人回执，响应中的额外字段不显示', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({ role: 'submitter' }))
    .mockResolvedValueOnce(reply({ request_id: 'fixture-1', status: 'received', updated_at: '2026-01-01T00:00:00Z', result: 'private-fixture' }, 201))
  vi.stubGlobal('fetch', fetch)
  open('/tools/filter/submit')
  fireEvent.change(await screen.findByLabelText('待处理文本'), { target: { value: 'synthetic' } })
  fireEvent.click(screen.getByRole('button', { name: '提交数据' }))
  expect(await screen.findByText('已收件')).toBeInTheDocument()
  expect(screen.queryByText('private-fixture')).toBeNull()
  expect(screen.queryByRole('link', { name: '人工过滤' })).toBeNull()
  expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/filter/session', '/api/filter/submissions'])
})

it('操作员可进入两库只读查询，提交者深链受限', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({ role: 'operator' }))
    .mockResolvedValueOnce(reply({ role: 'submitter' }))
  vi.stubGlobal('fetch', fetch)
  const view = open()
  expect(await screen.findByRole('button', { name: '人工过滤' })).toBeInTheDocument()
  for (const name of ['查询年龄库', '查询角色库']) {
    fireEvent.click(screen.getByRole('link', { name }))
    expect(screen.getByRole('button', { name })).toBeDisabled()
  }
  view.unmount()
  open('/tools/filter/characters')
  expect(await screen.findByText('当前身份无此操作权限。')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/filter/session', '/api/filter/session'])
})

it.each([404, 503])('服务未配置时不接受输入（%s）', async (status) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({}, status)))
  open()
  expect(await screen.findByText('过滤服务暂不可用。')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('提交者不能从人工过滤深链提交表单', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({ role: 'submitter' }))
  vi.stubGlobal('fetch', fetch)
  open('/tools/filter/filter')
  expect(await screen.findByText('当前身份无此操作权限。')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
})
