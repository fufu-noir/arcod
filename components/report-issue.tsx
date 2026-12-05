'use client';
import { useEffect, useRef, useState } from 'react';
import { Bug, X, Loader2 } from 'lucide-react';
import { useAuth } from '@/components/auth-provider';

import styles from './report-issue.module.css'

const reportCategories = [
  { value: 'interface', label: 'Interface' },
  { value: 'playback', label: 'Playback' },
  { value: 'download', label: 'Downloads' },
  { value: 'account', label: 'Account' },
  { value: 'other', label: 'Other' },
]

export function ReportIssueButton() {
  const dialog = useRef<HTMLDialogElement>(null)
  const requestKey = useRef('')
  const animation = useRef<Animation | null>(null)
  const outsidePress = useRef(false)
  useEffect(() => () => { animation.current?.cancel() }, [])
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('interface')
  const [page, setPage] = useState('/')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const { user, isGuest } = useAuth()
  function open() {
    if (dialog.current?.open) return
    if (receipt) { setTitle(''); setDescription(''); setReceipt(''); requestKey.current = '' }
    if (!requestKey.current) requestKey.current = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    setPage(window.location.protocol === 'file:' ? '/' : window.location.pathname.slice(0, 300))
    setError('')
    const element = dialog.current
    if (!element) return
    element.dataset.state = 'open'
    element.showModal()
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    animation.current = element.animate([
      { opacity: 0, transform: 'translateY(3px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ], { duration: reduced ? 0 : 110, easing: 'ease-out' })
  }
  function close() {
    animation.current?.cancel()
    outsidePress.current = false
    dialog.current?.close()
  }
  function isOutside(event: React.PointerEvent<HTMLDialogElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    return event.target === event.currentTarget && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true); setError('')
    try {
      const payload = { title: title.trim(), description: description.trim(), category, platform: 'site', page, requestKey: requestKey.current }
      if (!user || isGuest) throw new Error('Please sign in to report an issue.')
      const token = await user.getIdToken()
      const response = await fetch('/api/issues', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Unable to send your report.')
      setReceipt(result.id)
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to send your report. Please try again.') }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" onClick={open} aria-label="Report an issue" title="Report an issue" className="inline-flex h-8 w-fit items-center justify-self-start gap-1.5 rounded-lg px-2 text-xs text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
      <Bug size={14} /><span>Report an issue</span>
    </button>
    <dialog ref={dialog} onCancel={e => { e.preventDefault(); close() }} onPointerDown={e => { outsidePress.current = isOutside(e) }} onPointerUp={e => { if (outsidePress.current && isOutside(e)) close(); outsidePress.current = false }} onPointerCancel={() => { outsidePress.current = false }} aria-labelledby="site-report-title" className={styles.dialog}>
      <header className={styles.header}>
        <h2 id="site-report-title" className={styles.heading}>Report an issue</h2>
        <button type="button" onClick={close} aria-label="Close report form" className={styles.close}><X size={17} /></button>
      </header>
      {receipt ? <div role="status" className={styles.success}>
        <p className="text-base font-medium">Report sent.</p>
        <p className={styles.reference}>Reference #{receipt.slice(0, 8)}</p>
        <button autoFocus className={styles.submit} onClick={close}>Done</button>
      </div> : <form onSubmit={submit} className={styles.form}>
        <label className={styles.category}><span>Category</span><select disabled={busy} value={category} onChange={e => setCategory(e.target.value)}>{reportCategories.map(({value,label}) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label><span className={styles.label}>Title</span><input autoFocus required minLength={3} maxLength={120} value={title} onChange={e => setTitle(e.target.value)} disabled={busy} className={styles.field} placeholder="What isn’t working?" /></label>
        <div><label htmlFor="site-report-description" className={styles.label}>Description</label><textarea id="site-report-description" required minLength={10} maxLength={4000} rows={4} value={description} onChange={e => setDescription(e.target.value)} disabled={busy} className={styles.field} placeholder="What happened, and how can we reproduce it?" /><span aria-hidden="true" className={styles.counter}>{description.length.toLocaleString()} / 4,000</span></div>
        <p className={styles.context} title={page}>Page: {page}</p>
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <footer className={styles.footer}>
          <button type="button" onClick={close} className={styles.secondary}>Cancel</button>
          <button type="submit" disabled={busy} className={styles.submit}>{busy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" />}{busy ? 'Sending…' : 'Send report'}</button>
        </footer>
      </form>}
    </dialog>
  </>
}
