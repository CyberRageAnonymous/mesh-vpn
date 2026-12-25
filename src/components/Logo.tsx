import logoUrl from "../../resources/brand/icon-ui.png";

// The Mesh icon: the gold M orb mark, cropped with transparent squircle
// corners so it sits on glass without a square sticker behind it.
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
