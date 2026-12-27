import { useState, type CSSProperties } from "react";
import {
  ChevronRight,
  Code2,
  Copy,
  Eraser,
  ExternalLink,
  Feather,
  Globe,
  Monitor,
  Moon,
  Power,
  Route,
  ScrollText,
  Send,
  ShieldAlert,
  Shuffle,
  Sparkles,
  Sun,
  Wind,
  type LucideIcon,
} from "lucide-react";
import type {
  DnsSetting,
  MeshState,
  Settings as SettingsType,
  StyleSetting,
  ThemeSetting,
} from "../types";
import type { MeshActions } from "../hooks/useMesh";
import { LogoMark } from "../components/Logo";
import { Segmented, Switch } from "../components/Controls";
import { buildDiagnostics } from "../diagnostics";
import { platformLabel } from "../format";

function XLogo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.451-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117l11.966 15.644Z" />
    </svg>
  );
}

interface ToggleRow {
  key: keyof Pick<SettingsType, "smartRoute" | "autoFailover" | "autoConnect" | "killSwitch">;
  name: string;
  desc: string;
  tint: string;
  Icon: LucideIcon;
}

const TOGGLES: ToggleRow[] = [
  { key: "smartRoute", name: "Smart Route", desc: "Pick the fastest live relay automatically.", tint: "tint-violet", Icon: Route },
  { key: "autoFailover", name: "Auto Failover", desc: "Move to the next relay if the live one drops.", tint: "tint-cyan", Icon: Shuffle },
  { key: "autoConnect", name: "Auto Connect", desc: "Connect on launch when a relay is saved.", tint: "tint-mint", Icon: Power },
  { key: "killSwitch", name: "Kill Switch", desc: "Strict tunnel — blocks traffic if the VPN drops.", tint: "tint-pink", Icon: ShieldAlert },
];

export function SettingsScreen({
  state,
  actions,
  onOpenLogs,
}: {
  state: MeshState;
  actions: MeshActions;
  onOpenLogs: () => void;
}) {
  const [confirmReset, setConfirmReset] = useState(false);
  const updating = actions.isPending("updateSettings");
  const resetting = actions.isPending("resetTraffic");

  const setStyle = (style: StyleSetting) => void actions.updateSettings({ style });
  const setTheme = (theme: ThemeSetting) => void actions.updateSettings({ theme });
  const setDns = (dns: DnsSetting) => void actions.updateSettings({ dns });

  const handleReset = async () => {
    const ok = await actions.resetTraffic();
    setConfirmReset(false);
    if (ok) actions.pushToast("Traffic counters reset", "success");
  };

  const handleCopyDiagnostics = () => {
    void actions.copyText(buildDiagnostics(state), "Diagnostics copied");
  };

  return (
    <div className="page">
      <header className="rise" style={{ "--d": 0 } as CSSProperties}>
        <h1 className="page-title">Settings</h1>
        <p className="page-sub">Appearance, connection and data.</p>
      </header>

      <section className="glass settings-list rise" style={{ "--d": 1 } as CSSProperties} aria-label="Appearance">
        <div className="settings-card-title">
          <span className="section-label">Appearance</span>
        </div>
        <div className="card-body-pad">
          <div className="seg-group">
            <div className="field-label">Visual style</div>
            <Segmented<StyleSetting>
              ariaLabel="Visual style"
              value={state.settings.style}
              onChange={setStyle}
              options={[
                { value: "lite", label: (<><Feather size={15} aria-hidden="true" /> Lite</>) },
                { value: "glass", label: (<><Sparkles size={15} aria-hidden="true" /> Liquid Glass</>) },
              ]}
            />
            <p className="seg-note">
              Lite stays flat and fast on weaker phones. Liquid Glass adds soft depth and glow.
            </p>
          </div>
          <div className="seg-group">
            <div className="field-label">Color theme</div>
            <Segmented<ThemeSetting>
              ariaLabel="Theme"
              value={state.settings.theme}
              onChange={setTheme}
              options={[
                { value: "system", label: (<><Monitor size={15} aria-hidden="true" /> System</>) },
                { value: "dark", label: (<><Moon size={15} aria-hidden="true" /> Dark</>) },
                { value: "light", label: (<><Sun size={15} aria-hidden="true" /> Light</>) },
              ]}
            />
          </div>
        </div>
      </section>

      <section className="glass settings-list rise" style={{ "--d": 2 } as CSSProperties} aria-label="Connection">
        <div className="settings-card-title">
          <span className="section-label">Connection</span>
        </div>
        {TOGGLES.map((row) => (
          <div key={row.key} className="setting-row">
            <span className={`setting-icon ${row.tint}`} aria-hidden="true">
              <row.Icon size={19} strokeWidth={2.1} />
            </span>
            <div className="setting-text">
              <div className="setting-name">{row.name}</div>
              <div className="setting-desc">{row.desc}</div>
            </div>
            <Switch
              checked={state.settings[row.key]}
              disabled={updating}
              label={row.name}
              onChange={(v) => void actions.updateSettings({ [row.key]: v } as Partial<SettingsType>)}
            />
          </div>
        ))}
      </section>

      <section className="glass settings-list rise" style={{ "--d": 3 } as CSSProperties} aria-label="DNS">
        <div className="settings-card-title">
          <span className="section-label">DNS</span>
        </div>
        <div className="card-body-pad">
          <Segmented<DnsSetting>
            ariaLabel="DNS provider"
            value={state.settings.dns}
            onChange={setDns}
            options={[
              { value: "cloudflare", label: (<><Globe size={15} aria-hidden="true" /> Cloudflare</>), hint: "1.1.1.1" },
              { value: "google", label: (<><Globe size={15} aria-hidden="true" /> Google</>), hint: "8.8.8.8" },
            ]}
          />
        </div>
      </section>

      <section className="glass settings-list rise" style={{ "--d": 4 } as CSSProperties} aria-label="Data">
        <div className="settings-card-title">
          <span className="section-label">Data</span>
        </div>

        <div className="setting-row">
          <span className="setting-icon tint-slate" aria-hidden="true">
            <Eraser size={19} strokeWidth={2.1} />
          </span>
          <div className="setting-text">
            <div className="setting-name">Reset traffic counters</div>
            <div className="setting-desc">Clears session and lifetime totals.</div>
          </div>
          {confirmReset ? (
            <span className="confirm-inline">
              <span className="confirm-q">Reset?</span>
              <button type="button" className="mini-btn mini-btn-danger" onClick={() => void handleReset()} disabled={resetting} aria-label="Yes, reset traffic counters">
                Yes
              </button>
              <button type="button" className="mini-btn" onClick={() => setConfirmReset(false)} aria-label="Cancel resetting traffic counters">
                No
              </button>
            </span>
          ) : (
            <button type="button" className="mini-btn" onClick={() => setConfirmReset(true)} aria-label="Reset traffic counters">
              Reset
            </button>
          )}
        </div>

        <button type="button" className="setting-row pressable" onClick={onOpenLogs} aria-label="View logs">
          <span className="setting-icon tint-cyan" aria-hidden="true">
            <ScrollText size={19} strokeWidth={2.1} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>View logs</span>
            <span className="setting-desc" style={{ display: "block" }}>
              {state.logs.length} entr{state.logs.length === 1 ? "y" : "ies"} kept on this device.
            </span>
          </span>
          <ChevronRight className="setting-chevron" size={18} aria-hidden="true" />
        </button>

        <button type="button" className="setting-row pressable" onClick={handleCopyDiagnostics} aria-label="Copy diagnostics">
          <span className="setting-icon tint-violet" aria-hidden="true">
            <Copy size={19} strokeWidth={2.1} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>Copy diagnostics</span>
            <span className="setting-desc" style={{ display: "block" }}>
              Version, settings and recent logs. No secrets, ever.
            </span>
          </span>
          <ChevronRight className="setting-chevron" size={18} aria-hidden="true" />
        </button>
      </section>

      <section className="glass settings-list rise" style={{ "--d": 5 } as CSSProperties} aria-label="About Mesh VPN">
        <div className="about-card">
          <LogoMark size={86} />
          <div className="about-name">Mesh VPN</div>
          <div className="about-ver tnum">
            Version {state.version} · {platformLabel(state.platform)}
          </div>
          <p className="about-line">
            Free and open source. No accounts, no ads, no tracking.
          </p>
          <p className="about-line" style={{ marginTop: 2, color: "var(--ink-3)", fontSize: 12.5 }}>
            Routes through your own edge relays or free built-in Aether WARP.
          </p>
        </div>
        <button
          type="button"
          className="setting-row pressable"
          style={{ borderTop: "1px solid var(--stroke-soft)" }}
          onClick={() => void actions.openExternal("https://github.com/CyberRageAnonymous/mesh-vpn")}
          aria-label="Source and releases on GitHub"
        >
          <span className="setting-icon tint-slate" aria-hidden="true">
            <Code2 size={19} strokeWidth={2.1} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>Source &amp; releases</span>
            <span className="setting-desc" style={{ display: "block" }}>github.com/CyberRageAnonymous/mesh-vpn</span>
          </span>
          <ExternalLink className="setting-chevron" size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="setting-row pressable"
          style={{ borderTop: "1px solid var(--stroke-soft)" }}
          onClick={() => void actions.openExternal("https://t.me/cyberrageofficial")}
          aria-label="Telegram channel"
        >
          <span className="setting-icon tint-cyan" aria-hidden="true">
            <Send size={19} strokeWidth={2.1} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>Telegram channel</span>
            <span className="setting-desc" style={{ display: "block" }}>t.me/cyberrageofficial</span>
          </span>
          <ExternalLink className="setting-chevron" size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="setting-row pressable"
          style={{ borderTop: "1px solid var(--stroke-soft)" }}
          onClick={() => void actions.openExternal("https://x.com/CyberRageAnon")}
          aria-label="CyberRage on X"
        >
          <span className="setting-icon tint-violet" aria-hidden="true">
            <XLogo size={18} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>X account</span>
            <span className="setting-desc" style={{ display: "block" }}>x.com/CyberRageAnon</span>
          </span>
          <ExternalLink className="setting-chevron" size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="setting-row pressable"
          style={{ borderTop: "1px solid var(--stroke-soft)" }}
          onClick={() => void actions.openExternal("https://github.com/CluvexStudio/Aether")}
          aria-label="Aether WARP engine on GitHub"
        >
          <span className="setting-icon tint-cyan" aria-hidden="true">
            <Wind size={19} strokeWidth={2.1} />
          </span>
          <span className="setting-text">
            <span className="setting-name" style={{ display: "block" }}>Aether WARP engine</span>
            <span className="setting-desc" style={{ display: "block" }}>
              Free WARP built in. Powered by CluvexStudio/Aether (AGPL-3.0).
            </span>
          </span>
          <ExternalLink className="setting-chevron" size={17} aria-hidden="true" />
        </button>
      </section>
    </div>
  );
}
