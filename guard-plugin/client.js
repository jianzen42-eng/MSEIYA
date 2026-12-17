/**
 * Browser half of the rescue guard: heartbeats while the page is open and
 * sends a bye beacon when the tab is hidden/closed so the Host can exit.
 * The client id lives in sessionStorage, so reloading the same tab reuses it.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-rescue-guard',
  factory() {
    return {
      inject: [],
      apply(ctx) {
        let id = ''
        try {
          const existing = window.sessionStorage.getItem('dsh-rescue-guard-id')
          if (existing) id = existing
        } catch { /* sessionStorage 不可用 */ }
        if (!id) {
          id = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
            ? crypto.randomUUID()
            : `c${Date.now()}${Math.random().toString(36).slice(2)}`
          try { window.sessionStorage.setItem('dsh-rescue-guard-id', id) } catch { /* 忽略 */ }
        }
        let disposed = false

        const ping = () => {
          if (disposed) return
          fetch(`/rescue-guard/ping?id=${encodeURIComponent(id)}`, { method: 'POST', cache: 'no-store' })
            .catch(() => {})
        }
        const bye = () => {
          try { navigator.sendBeacon('/rescue-guard/bye', id) } catch { /* 忽略 */ }
        }
        const cleanup = () => {
          disposed = true
          clearInterval(timer)
          window.removeEventListener('pagehide', bye)
          window.removeEventListener('beforeunload', bye)
        }

        const timer = setInterval(ping, 5000)
        window.addEventListener('pagehide', bye)
        window.addEventListener('beforeunload', bye)
        ping()

        if (ctx && typeof ctx.effect === 'function') ctx.effect(() => cleanup)
        else if (ctx && typeof ctx.on === 'function') ctx.on('dispose', cleanup)
      },
    }
  },
})
