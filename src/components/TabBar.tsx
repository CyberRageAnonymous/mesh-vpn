import { House, Settings, Waypoints } from "lucide-react";
import type { TabId } from "../types";

const TABS: { id: TabId; label: string; Icon: typeof House }[] = [
  { id: "home", label: "Home", Icon: House },
  { id: "mesh", label: "Mesh", Icon: Waypoints },
  { id: "settings", label: "Settings", Icon: Settings },
];

export function TabBar({
  tab,
  onChange,
  showLiveDot,
}: {
  tab: TabId;
  onChange: (tab: TabId) => void;
  showLiveDot: boolean;
}) {
  return (
    <nav className={`tabbar${showLiveDot ? " is-live" : ""}`} aria-label="Main">
      {TABS.map(({ id, label, Icon }) => {
        const active = tab === id;
        return (
          <button
            key={id}
            type="button"
            className={`tab-btn${active ? " is-active" : ""}`}
            aria-current={active ? "page" : undefined}
            aria-label={label}
            onClick={() => onChange(id)}
          >
            <span className="tab-pill" aria-hidden="true" />
            <Icon size={20} strokeWidth={active ? 2.3 : 2} aria-hidden="true" />
            <span>{label}</span>
            {id === "home" && showLiveDot ? <span className="tab-live">ON</span> : null}
          </button>
        );
      })}
    </nav>
  );
}
