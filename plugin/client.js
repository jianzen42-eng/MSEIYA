/**
 * Browser half: one button beside Settings at the sidebar foot.
 *
 * Click → POST `/rescue/open?launch=1` → the Host process starts the system
 * browser itself. Going through the Host avoids depending on how the Electron
 * window handles `window.open`, which is what made an earlier version look dead.
 * If the request never lands, the button falls back to `window.open`.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-rescue-local',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const CSS = `
.dsh-rescue-btn {
  display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 8px; border-radius: 8px;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary); cursor: pointer;
  font: inherit; font-size: 12px; line-height: 1;
}
.dsh-rescue-btn:hover {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.dsh-rescue-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-rescue-btn[data-wide="false"] { padding: 0; width: 32px; justify-content: center; }
.dsh-rescue-btn[data-state="done"] { color: var(--dsw-alias-state-success-primary); }
.dsh-rescue-btn[data-state="fail"] { color: var(--dsw-alias-state-error-primary); }
`

    const LABELS = { idle: '在浏览器打开', busy: '打开中', done: '已打开', fail: '没打开' }

    function RescueButton(props) {
      const wide = props?.wide !== false
      const [state, setState] = React.useState('idle')

      const settle = (next) => {
        setState(next)
        window.setTimeout(() => setState('idle'), 2500)
      }

      const open = async () => {
        if (state === 'busy') return
        setState('busy')
        try {
          const response = await fetch('/rescue/open?mode=self&launch=1', { method: 'POST' })
          settle(response.ok ? 'done' : 'fail')
        } catch {
          // 主机没收到请求时，退回浏览器自己的弹窗路径。
          try {
            window.open('/rescue/open?mode=self', '_blank', 'noopener')
            settle('done')
          } catch {
            settle('fail')
          }
        }
      }

      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('button', {
          key: 'btn',
          type: 'button',
          className: 'dsh-rescue-btn',
          'data-wide': String(wide),
          'data-state': state,
          title: '用浏览器打开这个应用（应用本身坏了就用桌面的 DSH 应急版）',
          'aria-label': '用浏览器打开应急版',
          onClick: open,
        },
        h('svg', {
          key: 'icon',
          width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        },
        h('path', { d: 'M9.5 2.5h4v4' }),
        h('path', { d: 'M13.5 2.5L7.5 8.5' }),
        h('path', { d: 'M12 10.5v2.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V6.5A1.5 1.5 0 0 1 4 5h2.5' }),
        ),
        wide ? h('span', { key: 'label' }, LABELS[state] ?? LABELS.idle) : null,
        )
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-rescue-local',
          order: 50,
          label: '应急版',
        }, RescueButton))
      },
    }
  },
})
