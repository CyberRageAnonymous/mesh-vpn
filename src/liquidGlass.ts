// I used to generate displacement maps and track the pointer for specular
// light here. It looked nice but cost too much paint time, so now I just flip
// a class and let CSS handle the frosted glass.

export function installLiquidGlass(): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.add("lg-ready");
}
