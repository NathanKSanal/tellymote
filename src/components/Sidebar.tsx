import { motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  Grid2x2,
  LayoutDashboard,
  MonitorPlay,
  Radio,
  Settings2,
  ShieldCheck,
  Tv,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ViewId } from '../App';
import { useApp, useDisplayDevice } from '../lib/store';
import { cx, phaseLabel, phaseTone } from '../lib/format';

interface NavItem {
  id: ViewId;
  label: string;
  icon: typeof Tv;
  badge?: 'devices' | 'live';
}

const SECTIONS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: 'Control',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'devices', label: 'Devices', icon: Tv, badge: 'devices' },
      { id: 'live', label: 'Live screen', icon: MonitorPlay, badge: 'live' },
      { id: 'remote', label: 'Remote', icon: Radio },
    ],
  },
  {
    label: 'Library',
    items: [{ id: 'apps', label: 'Apps & favourites', icon: Grid2x2 }],
  },
  {
    label: 'System',
    items: [
      { id: 'diagnostics', label: 'Diagnostics', icon: Activity },
      { id: 'settings', label: 'Settings', icon: Settings2 },
    ],
  },
];

export function Sidebar({ view, onNavigate }: { view: ViewId; onNavigate: (view: ViewId) => void }) {
  const { state } = useApp();
  const device = useDisplayDevice();
  const tone = phaseTone(state.connection.phase);
  const live = state.connection.captureTransport !== 'none';
  const reduceMotion = useReducedMotion();
  let index = 0;

  return (
    <aside className="flex w-[228px] flex-none flex-col border-r border-black bg-[var(--slab)] text-[var(--slab-ink)]">
      <nav className="scroll-area flex-1 overflow-y-auto px-2.5 py-4">
        {SECTIONS.map((section) => (
          <div key={section.label} className="mb-5 last:mb-0">
            <div className="mono px-2 pb-2 text-[9px] font-semibold uppercase tracking-[0.16em] text-[#7d7a72]">{section.label}</div>
            <div className="space-y-0.5">
              {section.items.map((item) => {
                const Icon = item.icon;
                const active = view === item.id;
                index += 1;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="nav-item w-full"
                    data-active={active}
                    onClick={() => onNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                  >
                    {active && (
                      <motion.span
                        layoutId="nav-active"
                        className="pointer-events-none absolute inset-0 rounded-[2px] bg-[var(--bg)]"
                        transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 560, damping: 44 }}
                      />
                    )}
                    <span className="mono relative w-[15px] flex-none text-[9px] font-semibold opacity-55">{String(index).padStart(2, '0')}</span>
                    <Icon size={14} strokeWidth={1.9} className="relative flex-none" />
                    <span className="relative flex-1 text-left text-[12.5px]">{item.label}</span>
                    {item.badge === 'devices' && state.devices.length > 0 && (
                      <span className="mono relative text-[10px] opacity-60">{state.devices.length}</span>
                    )}
                    {item.badge === 'live' && live && (
                      <span className={cx('dot relative', state.connection.captureTransport === 'adb-png' ? 'bg-[#e0a030]' : 'bg-[#4ec487]')} />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="flex-none space-y-2.5 px-2.5 pb-3">
        <div className="rounded-[2px] border border-[#2b2c31] bg-[#1b1c20] p-2.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="mono text-[8.5px] font-semibold uppercase tracking-[0.16em] text-[#7d7a72]">Display</span>
            <span className={cx('status-orb', tone === 'ok' ? 'text-[#4ec487]' : tone === 'bad' ? 'text-[#ff7b72]' : tone === 'warn' ? 'text-[#e0a030]' : 'text-[#7d7a72]')} />
          </div>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11.5px] font-medium text-[var(--slab-ink)]">{device?.name ?? 'No display'}</div>
              <div className="truncate text-[10px] text-[var(--slab-muted)]">{phaseLabel(state.connection.phase)}</div>
            </div>
            {state.connection.phase === 'connected' ? (
              <Wifi size={12} className="text-[#4ec487]" />
            ) : (
              <WifiOff size={12} className="text-[#7d7a72]" />
            )}
          </div>
          <button
            type="button"
            className="mt-2.5 flex h-7 w-full items-center justify-between rounded-[2px] border border-[#34353b] px-2 text-[10.5px] text-[var(--slab-ink)] transition-colors hover:border-[var(--slab-ink)]"
            onClick={() => onNavigate('devices')}
          >
            Manage devices
            <span aria-hidden>→</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 px-1 text-[9.5px] text-[var(--slab-muted)]">
          <ShieldCheck size={11} className="text-[#4ec487]" />
          <span>Loopback capture · no cloud</span>
        </div>
      </div>
    </aside>
  );
}
