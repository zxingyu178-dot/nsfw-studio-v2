export type FilterRole = 'operator' | 'submitter'
export interface Receipt {
  request_id: string
  status: 'received' | 'processing' | 'needs_correction' | 'processed'
  updated_at: string
}

export class FilterServiceError extends Error {
  constructor(readonly status: number, receiptLookup = false) {
    super(status === 401 ? '请通过受权服务登录。' : status === 403 ? '当前身份无此操作权限。'
      : status === 404 && receiptLookup ? '未找到本人的这份回执。' : status === 422 ? '输入格式有误，请检查后重试。'
      : '过滤服务暂不可用。')
  }
}

// Only the isolated, same-origin filter service receives these requests.
async function call<T>(path: string, body?: object): Promise<T> {
  const response = await fetch('/api/filter' + path, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    throw new FilterServiceError(response.status, path.startsWith('/receipts/'))
  }
  return response.json() as Promise<T>
}

export const filterApi = {
  session: () => call<{ role: FilterRole }>('/session'),
  submit: (text: string) => call<Receipt>('/submissions', { text }),
  receipt: (id: string) => call<Receipt>('/receipts/' + encodeURIComponent(id)),
  filter: (text: string) => call<{ result: string }>('/operator/filter', { text }),
  lookup: (library: 'age' | 'characters', query: string) =>
    call<{ items: string[] }>('/operator/libraries/' + library, { query }),
}
