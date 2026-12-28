export type JevMode = "off" | "shadow" | "on";

export function jevMode(): JevMode {
  const value = process.env.JEV_RECOMMENDATION_MODE?.trim() || "off";
  if (value !== "off" && value !== "shadow" && value !== "on") {
    throw new Error("JEV_RECOMMENDATION_MODE must be off, shadow, or on.");
  }
  return value;
}
