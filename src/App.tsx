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

function savedSetting<T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

// Ink/navy backdrop with a couple of washes. Lite hides the washes.
function AuroraBackground() {
  return (
    <div className="aurora" aria-hidden="true">
      <div className="aurora-base" />
      <div className="aurora-wash wash-1" />
      <div className="aurora-wash wash-2" />
    </div>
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

  // Hosts pre-paint the saved style/theme in index.html. Respect those while
  // state is still null so the splash never snaps back to dark/lite.
  // "system" follows the OS live once state arrives.
  const root = document.documentElement;
  const themeSetting =
    state?.settings.theme ??
    savedSetting(root.dataset.themeSetting, ["system", "dark", "light"] as const, "system");
  const styleSetting =
    state?.settings.style ??
    savedSetting(root.dataset.styleSetting, ["lite", "glass"] as const, "lite");
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const media = window.matchMedia("(prefers-color-scheme: light)");

    const apply = () => {
      const resolved =
        themeSetting === "system" ? (media.matches ? "light" : "dark") : themeSetting;
      root.dataset.theme = resolved;
      root.style.colorScheme = resolved;
      root.dataset.style = styleSetting;
      root.dataset.themeSetting = themeSetting;
      root.dataset.styleSetting = styleSetting;
      if (meta) meta.content = resolved === "light" ? "#edf3f8" : "#05070f";
    };

    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [themeSetting, styleSetting]);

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
