import { useEffect, useState, type FormEvent } from 'react'
import { Link, Navigate, NavLink, Route, Routes } from 'react-router-dom'
import { filterApi, FilterServiceError, type FilterRole, type Receipt } from '../../api/filter'
import { PageHeader } from '../../components/layout/Page'
import { Button } from '../../components/ui'
import './filter.css'

const labels = { received: '已收件', processing: '处理中', needs_correction: '需修正', processed: '已处理' }
const actions = { submit: '提交数据', receipt: '查询本人回执', filter: '人工过滤', age: '查询年龄库', characters: '查询角色库' }
type Action = keyof typeof actions

function ToolForm({ action, onDenied }: { action: Action; onDenied: () => void }) {
  const [value, setValue] = useState('')
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const field = action === 'receipt' ? '请求编号' : action === 'age' || action === 'characters' ? '查询条件' : '待处理文本'
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    setReceipt(null)
    setResult(null)
    try {
      if (action === 'submit' || action === 'receipt') {
        const response = action === 'submit' ? await filterApi.submit(value) : await filterApi.receipt(value.trim())
        setReceipt(response)
      } else if (action === 'filter') {
        setResult((await filterApi.filter(value)).result)
      } else {
        const { items } = await filterApi.lookup(action, value)
        setResult(items.length ? items.join('\n') : '没有匹配项')
      }
      if (action !== 'receipt') setValue('')
    } catch (err) {
      if (err instanceof FilterServiceError && (err.status === 401 || err.status === 403)) onDenied()
      else setError(err instanceof FilterServiceError ? err.message : '过滤服务暂不可用。')
    } finally { setBusy(false) }
  }
  return <section className="filter-tool__panel">
    <h2>{actions[action]}</h2>
    <form onSubmit={submit}>
      <label>{field}
        <textarea className="ds-input" rows={field === '待处理文本' ? 5 : 2}
          autoComplete="off" spellCheck={false} required value={value} onChange={e => setValue(e.target.value)} />
      </label>
      <Button type="submit" variant="primary" loading={busy} disabled={!value.trim()}>{actions[action]}</Button>
    </form>
    {error && <p role="alert">{error}</p>}
    {receipt && <dl aria-label="本人回执" role="status">
      <dt>请求编号</dt><dd>{receipt.request_id}</dd><dt>状态</dt><dd>{labels[receipt.status]}</dd>
      <dt>更新时间</dt><dd><time dateTime={receipt.updated_at}>{new Date(receipt.updated_at).toLocaleString('zh-CN')}</time></dd>
    </dl>}
    {result !== null && <output>{result}</output>}
  </section>
}

export default function FilterPage() {
  const [role, setRole] = useState<FilterRole | null>(null)
  const [message, setMessage] = useState('正在确认访问权限…')
  useEffect(() => {
    let active = true
    filterApi.session().then(({ role }) => {
      if (!active) return
      if (role === 'submitter' || role === 'operator') setRole(role)
      else setMessage('当前身份无访问权限。')
    }).catch(err => {
      if (active) setMessage(err instanceof FilterServiceError ? err.message : '过滤服务暂不可用。')
    })
    return () => { active = false }
  }, [])
  function deny() { setRole(null); setMessage('会话权限已失效，请重新登录。') }
  const allowed: Action[] = role === 'operator' ? ['filter', 'age', 'characters'] : ['submit', 'receipt']
  return <div className="filter-tool">
    <PageHeader title="过滤口" actions={<Link to="/">返回生产台</Link>} />
    {role ? <>
      <nav aria-label="过滤工具">{allowed.map(action =>
        <NavLink end key={action} to={'/tools/filter/' + action}>{actions[action]}</NavLink>
      )}</nav>
      <Routes>
        <Route index element={<Navigate replace to={allowed[0]} />} />
        {allowed.map(action => (
          <Route key={action} path={action} element={<ToolForm key={action} action={action} onDenied={deny} />} />
        ))}
        <Route path="*" element={<p role="status">当前身份无此操作权限。</p>} />
      </Routes>
    </> : <p className="filter-tool__panel" role="status">{message}</p>}
  </div>
}
