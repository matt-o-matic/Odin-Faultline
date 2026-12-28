type BrandLogoVariant = "horizontal" | "stacked";

export function BrandLogo({
  variant,
  className = "",
}: {
  variant: BrandLogoVariant;
  className?: string;
}) {
  const file = variant === "horizontal"
    ? "faultline-logo-horizontal"
    : "faultline-mark-square";
  return (
    <span
      className={`brand-logo is-${variant} ${className}`.trim()}
      role="img"
      aria-label="Faultline"
    >
      <img
        className="brand-logo-image is-light"
        src={`/brand/${file}-on-light.png`}
        alt=""
      />
      <img
        className="brand-logo-image is-dark"
        src={`/brand/${file}-on-dark.png`}
        alt=""
      />
    </span>
  );
}
