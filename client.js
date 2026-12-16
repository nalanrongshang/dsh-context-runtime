window.__ModuleLoader__.load({
  id: 'dsh-context-runtime',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API_ROUTE = 'api/dsh-context-runtime';
    const STYLE = {
      root: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px', fontSize: '12px', color: 'inherit', pointerEvents: 'auto' },
      row: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 10px', border: '1px solid rgba(127,127,127,0.36)', borderRadius: '999px', background: 'rgba(127,127,127,0.06)', color: 'inherit', font: 'inherit', fontSize: '12px', lineHeight: '18px', cursor: 'pointer' },
      panel: { padding: '5px 8px', border: '1px solid rgba(127,127,127,0.24)', borderRadius: '10px', background: 'rgba(127,127,127,0.06)', maxWidth: 'min(560px, calc(100vw - 32px))' },
      hint: { color: 'rgba(127,127,127,0.95)', fontSize: '11.5px' },
      warn: { color: '#c78a20', fontSize: '11.5px' },
      dot: (color) => ({ width: '7px', height: '7px', borderRadius: '50%', background: color, display: 'inline-block' }),
    };
    async function call(endpoint, payload, signal) {
      const response = await fetch(new URL(API_ROUTE, globalThis.document?.baseURI ?? 'http://localhost/'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ endpoint, payload }), ...(signal ? { signal } : {}),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.ok !== true) throw new Error(result?.error?.message || 'context runtime unavailable');
      return result.value;
    }
    function RuntimeStatus(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';
      const [data, setData] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [error, setError] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const mounted = React.useRef(true);
      React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
      React.useEffect(() => {
        if (!sessionId) return undefined;
        let cancelled = false; let timer = null; let failures = 0;
        const poll = async () => {
          if (cancelled) return;
          try {
            const controller = new AbortController();
            const value = await call('get', { sessionId }, controller.signal);
            failures = 0; if (!cancelled && mounted.current) { setData(value); setError(''); }
          } catch (err) {
            if (err?.name !== 'AbortError') failures += 1;
            if (!cancelled && err?.name !== 'AbortError' && mounted.current) setError(err?.message || '上下文状态不可用');
          }
          if (!cancelled) timer = setTimeout(poll, failures ? Math.min(10000, 2500 * (2 ** failures)) : 2500);
        };
        poll();
        return () => { cancelled = true; if (timer) clearTimeout(timer); };
      }, [sessionId]);
      async function approveChecks(workItemId) {
        if (busy) return;
        setBusy(true); setError('');
        try {
          const controller = new AbortController();
          const value = await call('approve-checks', { sessionId, workItemId }, controller.signal);
          if (mounted.current) setData(value);
        } catch (err) { if (mounted.current) setError(err?.message || '确认检查失败'); }
        finally { if (mounted.current) setBusy(false); }
      }
      if (!sessionId || !data?.enabled || data.empty || !data.summary) return null;
      const s = data.summary; const c = s.counts || {};
      const color = (c.stale || 0) > 0 ? '#c78a20' : (c.verified || 0) === (c.workItems || 0) && c.workItems > 0 ? '#3a9b68' : '#4a7de8';
      return h('div', { style: STYLE.root, 'data-context-runtime': 'status' },
        h('div', { style: STYLE.row },
          h('button', { type: 'button', style: STYLE.pill, onClick: () => setOpen((v) => !v), title: '点击查看工作项、证据和上下文摘要' },
            h('span', { style: STYLE.dot(color) }),
            `运行时：${c.workItems || 0} 工作项 · ${c.verified || 0} 已验证${c.stale ? ` · ${c.stale} 待复验` : ''}`,
            h('span', { style: { opacity: 0.65, fontSize: '10px' } }, open ? ' ▲' : ' ▼'),
          ),
          h('span', { style: STYLE.hint }, `上下文约 ${data.workingSetTokens ?? Math.ceil((data.workingSet || '').length / 4)} tokens`),
        ),
        open ? h('div', { style: STYLE.panel },
          (s.items || []).slice(0, 12).map((item) => h('div', { key: item.id, style: STYLE.row },
            h('span', { style: item.status === 'stale' || item.status === 'blocked' ? STYLE.warn : STYLE.hint }, `${item.id} [${item.status}]`),
            h('span', null, item.title),
            item.needsCheckApproval ? h('button', { type: 'button', disabled: busy, style: { padding: '0 7px', border: '1px solid rgba(127,127,127,0.36)', borderRadius: '999px', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '11px', cursor: 'pointer' }, onClick: () => approveChecks(item.id) }, '确认检查') : null,
            item.evidenceStatus ? h('span', { style: STYLE.hint }, `证据:${item.evidenceStatus}`) : null,
          )),
          (s.items || []).length > 12 ? h('div', { style: STYLE.hint }, `还有 ${s.items.length - 12} 项，请让助手调用 work_state。`) : null,
          h('div', { style: STYLE.hint }, '要让助手查看完整账本，直接问“当前工作项和证据是什么”。'),
        ) : null,
        error ? h('div', { style: { color: '#d35b5b', fontSize: '11.5px' } }, error) : null,
      );
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        const register = (slot, id, order) => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id, order, label: '上下文运行时' }, RuntimeStatus));
        register('conversation.composer.dock', 'context-runtime-status', 20);
        register('conversation.hero.options', 'context-runtime-status-hero', 20);
      },
    };
  },
});
