import { MonitorPlay, ShieldCheck, Tv } from 'lucide-react';
import { useApp, useDisplayDevice } from '../lib/store';
import { cx, phaseLabel, phaseTone, remoteTransportLabel } from '../lib/format';

const TONE_CLASS: Record<string, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  bad: 'text-bad',
  idle: 'text-faint',
};

export function TitleBar() {
  const { state } = useApp();
  const device = useDisplayDevice();
  const tone = phaseTone(state.connection.phase);
  const connected = state.connection.phase === 'connected' || state.connection.phase === 'degraded';

  return (
    <header
      className={cx(
        'drag-region relative z-30 flex h-11 flex-none items-center border-b bg-[var(--bg)] pr-[148px]',
        connected ? 'border-[var(--accent)]' : 'border-[var(--ink)]',
      )}
    >
      <div className="flex w-[228px] flex-none items-center gap-2.5 px-4">
        <div className="grid h-[22px] w-[22px] place-items-center rounded-[2px] border border-[var(--ink)] bg-[var(--ink)] text-[var(--bg)]">
          <Tv size={12} strokeWidth={2.2} />
        </div>
        <span className="display text-[14px] font-bold tracking-[0.005em] text-ink">TellyMote</span>
        <span className="mono text-[10px] text-faint">{state.appInfo?.version ? `v${state.appInfo.version}` : ''}</span>
      </div>

      <div className="h-4 w-px bg-[var(--line)]" />

      <div className="flex min-w-0 flex-1 items-center gap-2.5 px-4">
        <span className={cx('status-orb', TONE_CLASS[tone])} />
        <span className="truncate text-[12px] font-medium text-ink">{device?.name ?? 'No display selected'}</span>
        <span className="text-[11px] text-faint">{phaseLabel(state.connection.phase)}</span>
        {state.connection.remoteTransport !== 'none' && (
          <span className="chip chip-accent hidden sm:inline-flex">{remoteTransportLabel(state.connection.remoteTransport)}</span>
        )}
        {state.connection.captureTransport !== 'none' && (
          <span className="chip hidden md:inline-flex">
            <MonitorPlay size={10} />
            {state.connection.captureTransport === 'adb-h264' ? 'Video' : 'Screens'}
          </span>
        )}
      </div>

      <div className="no-drag mono flex items-center gap-1.5 pr-4 text-[9.5px] font-semibold uppercase tracking-[0.12em] text-faint">
        <ShieldCheck size={11} className="text-ok" />
        <span className="hidden lg:inline">Local only</span>
      </div>
    </header>
  );
}
