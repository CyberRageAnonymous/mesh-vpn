import { Globe2 } from "lucide-react";
import { isCountryCode } from "../countries";
import irFlag from "../assets/flags/ir.jpg";

// Offline flag badge. Sprite from flag-icons (MIT), never hits the network;
// IR uses my own lion-and-sun flag image; unknown codes fall back to a globe.
export function Flag({
  code,
  size = 20,
  className = "",
}: {
  code: string | null | undefined;
  size?: number;
  className?: string;
}) {
  const cc = isCountryCode(code) ? code : null;
  const width = Math.round((size * 4) / 3);
  return (
    <span
      className={`flag-badge${cc ? "" : " flag-empty"}${className ? " " + className : ""}`}
      style={{ width, height: size }}
      aria-hidden="true"
    >
      {cc === "IR" ? (
        <img className="flag-img" src={irFlag} alt="" draggable={false} />
      ) : cc ? (
        <span className={`fi fi-${cc.toLowerCase()}`} />
      ) : (
        <Globe2 size={Math.round(size * 0.62)} strokeWidth={2} />
      )}
    </span>
  );
}
