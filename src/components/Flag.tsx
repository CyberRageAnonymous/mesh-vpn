import { Globe2 } from "lucide-react";
import { isCountryCode } from "../countries";

// Small offline flag badge. The sprite comes from flag-icons (MIT) and
// never hits the network; unknown codes fall back to a globe icon.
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
      {cc ? (
        <span className={`fi fi-${cc.toLowerCase()}`} />
      ) : (
        <Globe2 size={Math.round(size * 0.62)} strokeWidth={2} />
      )}
    </span>
  );
}
