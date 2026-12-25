import { useCallback, useEffect, useState } from "react";
import { useMesh } from "./hooks/useMesh";
import type { AddKind, TabId } from "./types";
import { LogoMark } from "./components/Logo";
import { TabBar } from "./components/TabBar";
import { Toasts } from "./components/Toasts";
import { HomeScreen } from "./screens/Home";
import { MeshScreen } from "./screens/Mesh";
import { SettingsScreen } from "./screens/Settings";
import { AddRelaySheet } from "./sheets/AddRelaySheet";
import { LogsSheet } from "./sheets/LogsSheet";

type SheetId = "add" | "logs" | null;

const MESH_NODES: [number, number][] = [
  [101, 193],
  [236, 286],
  [338, 272],
  [62, 538],
  [252, 640],
  [394, 728],
  [152, 112],
  [352, 300],
  [316, 530],
  [404, 652],
  [156, 246],
  [72, 452],
  [226, 252],
  [344, 134],
  [344, 370],
  [98, 560],
  [248, 710],
  [214, 828],
];

function AuroraBackground() {
  return (
    <>
      <div className="aurora" aria-hidden="true">
        <div className="aurora-base" />
        <div className="blob blob-1" />
        <div className="blob blob-2" />
        <div className="blob blob-3" />
        <div className="blob blob-4" />
        <div className="blob blob-5" />
        <div className="aurora-swirl" />
        <svg
          className="aurora-mesh"
          viewBox="0 0 430 932"
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <linearGradient id="mesh-grad-a" x1="0%" y1="0%" x2="100%" y2="60%">
              <stop offset="0%" stopColor="#5be4ff" />
              <stop offset="50%" stopColor="#8f7dff" />
              <stop offset="100%" stopColor="#ff7fd8" />
            </linearGradient>
            <linearGradient id="mesh-grad-b" x1="100%" y1="0%" x2="0%" y2="80%">
              <stop offset="0%" stopColor="#ffd47e" />
              <stop offset="48%" stopColor="#ff8ad0" />
              <stop offset="100%" stopColor="#6cd9ff" />
            </linearGradient>
            <linearGradient id="mesh-grad-c" x1="0%" y1="20%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#7ef5d3" />
              <stop offset="52%" stopColor="#73b9ff" />
              <stop offset="100%" stopColor="#a78dff" />
            </linearGradient>
            <radialGradient id="mesh-node">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
              <stop offset="38%" stopColor="#ccf5ff" stopOpacity="0.6" />
              <stop offset="100%" stopColor="#ccf5ff" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g fill="none" strokeLinecap="round">
            <g className="mesh-glow">
              <path d="M-30 150 C 70 120 130 250 235 286 S 390 250 470 312" stroke="url(#mesh-grad-a)" strokeWidth="12" />
              <path d="M-30 560 C 80 508 150 592 252 640 S 392 756 470 700" stroke="url(#mesh-grad-b)" strokeWidth="12" />
              <path d="M64 -40 C 122 170 288 150 352 300 S 296 540 408 650 S 392 860 292 980" stroke="url(#mesh-grad-c)" strokeWidth="12" />
              <path d="M480 190 C 372 250 258 132 156 246 S 52 446 96 590" stroke="url(#mesh-grad-a)" strokeWidth="12" />
              <circle cx="344" cy="252" r="118" stroke="url(#mesh-grad-b)" strokeWidth="11" />
              <circle cx="98" cy="710" r="150" stroke="url(#mesh-grad-c)" strokeWidth="11" />
            </g>
            <g className="mesh-lines">
              <path d="M-30 150 C 70 120 130 250 235 286 S 390 250 470 312" stroke="url(#mesh-grad-a)" strokeWidth="1.7" />
              <path d="M-30 560 C 80 508 150 592 252 640 S 392 756 470 700" stroke="url(#mesh-grad-b)" strokeWidth="1.7" />
              <path d="M64 -40 C 122 170 288 150 352 300 S 296 540 408 650 S 392 860 292 980" stroke="url(#mesh-grad-c)" strokeWidth="1.7" />
              <path d="M480 190 C 372 250 258 132 156 246 S 52 446 96 590" stroke="url(#mesh-grad-a)" strokeWidth="1.5" />
              <path
                d="M-20 360 C 96 330 190 390 280 352 S 404 318 470 360"
                stroke="url(#mesh-grad-c)"
                strokeWidth="1.2"
                strokeDasharray="3 9"
                opacity="0.75"
              />
              <path
                d="M-20 820 C 90 786 210 850 300 806 S 412 752 470 790"
                stroke="url(#mesh-grad-a)"
                strokeWidth="1.2"
                strokeDasharray="3 9"
                opacity="0.7"
              />
              <circle cx="344" cy="252" r="118" stroke="url(#mesh-grad-b)" strokeWidth="1.4" />
              <circle cx="344" cy="252" r="78" stroke="url(#mesh-grad-a)" strokeWidth="1" strokeDasharray="2 10" opacity="0.6" />
              <circle cx="98" cy="710" r="150" stroke="url(#mesh-grad-c)" strokeWidth="1.4" />
              <circle cx="98" cy="710" r="104" stroke="url(#mesh-grad-b)" strokeWidth="1" strokeDasharray="2 10" opacity="0.6" />
            </g>
            <g className="mesh-nodes">
              {MESH_NODES.map(([cx, cy]) => (
                <g key={`${cx}-${cy}`}>
                  <circle cx={cx} cy={cy} r="14" fill="url(#mesh-node)" />
                  <circle cx={cx} cy={cy} r="2.3" fill="#f4fdff" />
                </g>
              ))}
            </g>
          </g>
        </svg>
        <div className="spark spark-1" />
        <div className="spark spark-2" />
        <div className="spark spark-3" />
      </div>
      <div className="grain" aria-hidden="true" />
    </>
  );
}

export default function App() {
  const { state, bootError, toasts, actions } = useMesh();
  const [tab, setTab] = useState<TabId>("home");
  const [sheet, setSheet] = useState<SheetId>(null);
  const [addKind, setAddKind] = useState<AddKind>("link");

  const openAdd = useCallback((kind: AddKind = "link") => {
    setAddKind(kind);
    setSheet("add");
  }, []);

  const openLogs = useCallback(() => setSheet("logs"), []);
  const closeSheet = useCallback(() => setSheet(null), []);

  // Theme comes from the host state. "system" follows the OS live.
  const themeSetting = state?.settings.theme ?? "dark";
  useEffect(() => {
    const root = document.documentElement;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const media = window.matchMedia("(prefers-color-scheme: light)");

    const apply = () => {
      const resolved =
        themeSetting === "system" ? (media.matches ? "light" : "dark") : themeSetting;
      root.dataset.theme = resolved;
      root.style.colorScheme = resolved;
      if (meta) meta.content = resolved === "light" ? "#edf3f8" : "#05070f";
    };

    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [themeSetting]);

  // Start each tab at the top.
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "auto" });
  }, [tab]);

  if (!state) {
    return (
      <>
        <AuroraBackground />
        <div className="drag-strip" aria-hidden="true" />
        <div className="splash">
          <div className="splash-pulse">
            <LogoMark size={94} />
          </div>
          <div>
            <div className="splash-name">
              MESH <span className="brand-accent">VPN</span>
            </div>
            <p className="splash-sub" style={{ marginTop: 10 }}>
              {bootError ?? "Warming up the mesh…"}
            </p>
          </div>
          {bootError ? (
            <button type="button" className="btn btn-primary" onClick={() => void actions.refresh()}>
              Try again
            </button>
          ) : null}
        </div>
        <Toasts toasts={toasts} onDismiss={actions.dismissToast} />
      </>
    );
  }

  return (
    <>
      <AuroraBackground />
      <div className="drag-strip" aria-hidden="true" />

      <div className="app">
        <div key={tab}>
          {tab === "home" ? (
            <HomeScreen
              state={state}
              actions={actions}
              onOpenLogs={openLogs}
              onOpenAdd={() => openAdd("link")}
              onGoMesh={() => setTab("mesh")}
            />
          ) : tab === "mesh" ? (
            <MeshScreen state={state} actions={actions} onOpenAdd={openAdd} />
          ) : (
            <SettingsScreen state={state} actions={actions} onOpenLogs={openLogs} />
          )}
        </div>
      </div>

      <TabBar tab={tab} onChange={setTab} showLiveDot={state.status === "connected"} />
      <Toasts toasts={toasts} onDismiss={actions.dismissToast} />

      <AddRelaySheet
        open={sheet === "add"}
        initialKind={addKind}
        onClose={closeSheet}
        actions={actions}
      />
      <LogsSheet open={sheet === "logs"} onClose={closeSheet} state={state} actions={actions} />
    </>
  );
}
