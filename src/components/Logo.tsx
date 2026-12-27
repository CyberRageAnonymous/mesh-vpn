import logoUrl from "../../resources/brand/icon-ui.png";

// Mesh icon: gold M orb mark with transparent squircle corners, so there's no
// square background on glass.
export function LogoMark({
  size = 44,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <img
      className={`logo-mark${className ? ` ${className}` : ""}`}
      src={logoUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      style={{ width: size, height: size }}
    />
  );
}
